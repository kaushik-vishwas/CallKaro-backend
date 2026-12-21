/**
 * Admin dashboard: financial summary for a reporting period.
 *
 * Periods (India time, IST):
 *   daily   → today (from 00:00 IST)
 *   monthly → this month (from the 1st, 00:00 IST)
 *   last90  → last 90 days (today and the 89 days before, from 00:00 IST)
 *   all     → all time
 * Every figure is for that window unless noted as a current balance.
 */
const Caller = require('../models/Caller');
const Call = require('../models/Call');
const Order = require('../models/Order');
const Withdrawal = require('../models/Withdrawal');
const GiftTransaction = require('../models/GiftTransaction');
const EarningLedger = require('../models/EarningLedger');
const {realPaidOrderFilter, freeRowFilterStages, adminEarningsSummary} = require('./revenue.service');
const {getCallSplit} = require('./callSplit.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const TZ_OFFSET_MS = 330 * 60 * 1000; // IST is UTC+05:30, no DST

const PERIODS = ['daily', 'last7', 'last30', 'last90', 'all'];

function istDayStart(ts) {
  const shifted = ts + TZ_OFFSET_MS;
  return shifted - (shifted % DAY_MS) - TZ_OFFSET_MS;
}

/** Start of the reporting window for a period, as a Date (IST boundaries). */
function periodStart(period, now = Date.now()) {
  if (period === 'monthly') {
    const d = new Date(now + TZ_OFFSET_MS);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - TZ_OFFSET_MS);
  }
  if (period === 'last7') {
    return new Date(istDayStart(now) - 6 * DAY_MS);
  }
  if (period === 'last30') {
    return new Date(istDayStart(now) - 29 * DAY_MS);
  }
  if (period === 'last90') {
    return new Date(istDayStart(now) - 89 * DAY_MS);
  }
  if (period === 'all') {
    return new Date(0);
  }
  return new Date(istDayStart(now));
}

function normalizePeriod(value) {
  const period = String(value || '').toLowerCase();
  return PERIODS.includes(period) ? period : 'daily';
}

const round2 = value => Math.round((Number(value) || 0) * 100) / 100;

/** Share of the ledger row total that goes to each party, in the configured split. */
function configuredPercents() {
  const split = getCallSplit();
  return {
    admin: Number(split.adminPercent) || 0,
    agent: Number(split.agentPercent) || 0,
    receiver: Number(split.receiverPercent) || 0,
  };
}

async function getFinancialSummary(periodInput, now = Date.now()) {
  const period = normalizePeriod(periodInput);
  const from = periodStart(period, now);
  const range = {$gte: from};

  const [rechargeAgg, callAgg, giftAgg, walletAgg, shareAgg, payoutAgg] = await Promise.all([
    // Recharge income: real paid recharge orders in the window (INR).
    Order.aggregate([
      {$match: realPaidOrderFilter({createdAt: range})},
      {$group: {_id: null, amount: {$sum: {$ifNull: ['$amount', 0]}}}},
    ]),
    // Coins spent on talk time by callers (promo, reward and wallet coins).
    Call.aggregate([
      {$match: {createdAt: range}},
      {$group: {_id: null, coins: {$sum: {$ifNull: ['$coinsCharged', 0]}}}},
    ]),
    // Coins spent on gifts by callers.
    GiftTransaction.aggregate([
      {$match: {createdAt: range}},
      {$group: {_id: null, coins: {$sum: {$ifNull: ['$totalCoins', 0]}}}},
    ]),
    // Unused caller balances right now (a current balance, not period based).
    Caller.aggregate([
      {
        $group: {
          _id: null,
          coins: {
            $sum: {
              $add: [
                {$ifNull: ['$coins', 0]},
                {$ifNull: ['$promoCoins', 0]},
                {$ifNull: ['$rewardCoins', 0]},
              ],
            },
          },
        },
      },
    ]),
    // Revenue split for paid ledger rows (free welcome minutes excluded), in INR.
    EarningLedger.aggregate([
      {
        $match: {
          source: {$ne: 'withdrawal'},
          'meta.grossInr': {$gt: 0},
          createdAt: range,
        },
      },
      ...freeRowFilterStages(),
      {
        $group: {
          _id: null,
          admin: {$sum: {$ifNull: ['$meta.adminInr', 0]}},
          agent: {$sum: {$ifNull: ['$meta.agentInr', 0]}},
          receiver: {$sum: {$ifNull: ['$meta.receiverInr', 0]}},
        },
      },
    ]),
    // Receiver withdrawals: paid in the window, and still waiting in the window.
    Withdrawal.aggregate([
      {
        $match: {
          $or: [
            {status: 'paid', paidAt: range},
            {status: {$in: ['pending_review', 'approved']}, createdAt: range},
          ],
        },
      },
      {
        $group: {
          _id: {$cond: [{$eq: ['$status', 'paid']}, 'paid', 'pending']},
          amount: {$sum: {$ifNull: ['$netInr', 0]}},
          count: {$sum: 1},
        },
      },
    ]),
  ]);

  const recharge = round2(rechargeAgg[0]?.amount);
  const talkCoins = Math.round(callAgg[0]?.coins || 0);
  const giftCoins = Math.round(giftAgg[0]?.coins || 0);
  const unusedWalletCoins = Math.round(walletAgg[0]?.coins || 0);

  const shares = shareAgg[0] || {};
  const adminInr = round2(shares.admin);
  const agentInr = round2(shares.agent);
  const receiverInr = round2(shares.receiver);
  const distributionTotal = round2(adminInr + agentInr + receiverInr);
  const sharePct = value =>
    distributionTotal > 0 ? round2((value / distributionTotal) * 100) : 0;

  // Ledger gross is only the receiver's half of each call (the share that is split
  // receiver / agent / admin). Talk-time loss is the other part of the charge, which
  // admin keeps. They do not overlap, so the pool is the ledger gross as-is.
  const earn = await adminEarningsSummary(from);
  const poolInr = round2(earn.paidGross);
  const talkLossInr = round2(earn.retained);
  const pcts = configuredPercents();
  const poolPart = pct => round2((poolInr * pct) / 100);
  const adminCommissionInr = poolPart(pcts.admin);
  const platform = {
    grossInr: round2(poolInr + talkLossInr),
    talkLossInr,
    retainedInr: talkLossInr,
    receiverPoolInr: poolInr,
    adminCommissionInr,
    adminTotalInr: round2(talkLossInr + adminCommissionInr),
    pool: {
      admin: {pct: pcts.admin, inr: adminCommissionInr},
      agent: {pct: pcts.agent, inr: poolPart(pcts.agent)},
      receiver: {pct: pcts.receiver, inr: poolPart(pcts.receiver)},
    },
  };
  // Final view of the total talk value: the amounts actually credited in the ledger
  // (what agents and receivers earned, and what admin earned), plus talk-time loss for admin.
  platform.finalSplit = {
    total: round2(talkLossInr + adminInr + agentInr + receiverInr),
    admin: round2(talkLossInr + adminInr),
    agent: agentInr,
    receiver: receiverInr,
  };

  const payouts = {
    receiver: {paid: 0, paidCount: 0, pending: 0, pendingCount: 0},
  };
  for (const row of payoutAgg) {
    if (row._id === 'paid') {
      payouts.receiver.paid = round2(row.amount);
      payouts.receiver.paidCount = row.count;
    } else {
      payouts.receiver.pending = round2(row.amount);
      payouts.receiver.pendingCount = row.count;
    }
  }

  return {
    period,
    from: from.toISOString(),
    recharge: {
      income: recharge,
      coinsConsumed: {
        talk: talkCoins,
        gifts: giftCoins,
        total: talkCoins + giftCoins,
      },
      unusedWalletBalanceCoins: unusedWalletCoins,
      unusedWalletBalanceNote: 'Current balance of all callers (not limited to the period).',
    },
    platform,
    distribution: {
      configuredPercents: configuredPercents(),
      admin: {inr: adminInr, sharePct: sharePct(adminInr)},
      agent: {inr: agentInr, sharePct: sharePct(agentInr)},
      receiver: {inr: receiverInr, sharePct: sharePct(receiverInr)},
      total: distributionTotal,
    },
    payouts: {
      agent: {
        paid: 0,
        pending: agentInr,
        tracked: false,
        note: 'Agents have no payout records yet, so the agent share for the period is shown as pending.',
      },
      receiver: {
        ...payouts.receiver,
        // Earned in the period from call and chat splits (same basis as the agent share).
        earned: receiverInr,
        // Unpaid share for the period, shown the same way as the agent pending amount.
        pending: round2(Math.max(0, receiverInr - payouts.receiver.paid)),
      },
    },
    admin: {
      previousWithdrawals: 0,
      eligibleWithdrawal: adminInr,
      tracked: false,
      note: 'No admin withdrawals are recorded yet. Eligible = admin share for the period.',
    },
  };
}

module.exports = {
  getFinancialSummary,
  periodStart,
  normalizePeriod,
  PERIODS,
};
