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
const Message = require('../models/Message');
const {getPlatformNumber} = require('./platformSettings.service');

/** Talk-minutes milestone → the platform setting that holds its coin reward. */
const MILESTONE_COIN_KEYS = {30: 'milestone30Coins', 60: 'milestone60Coins', 120: 'milestone120Coins'};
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
      {$group: {_id: null, amount: {$sum: {$ifNull: ['$amount', 0]}}, coins: {$sum: {$ifNull: ['$coins', 0]}}}},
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

  // ---- Cash trail (presentation only: no billing or payout percentage changes) ----
  // Cash in is what callers paid. Coins are turned into cash at the average price they were
  // sold for, so the figures add up to the cash that was actually received.
  const [poolAgg, callFlagAgg, allSoldAgg, allCallsAgg, allGiftsAgg, giftLedgerAgg, chatSpendAgg, allChatAgg, chatLedgerAgg, promoRewardAgg, milestoneCallers] = await Promise.all([
    // Paid call pool shares (receiver / agent / admin), on the admin-rate basis.
    EarningLedger.aggregate([
      {$match: {source: 'video_call', 'meta.grossInr': {$gt: 0}, createdAt: range}},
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
    // Charged calls that ended as network failures, and calls billed while lasting 0 seconds.
    Call.aggregate([
      {$match: {createdAt: range, coinsCharged: {$gt: 0}}},
      {
        $group: {
          _id: null,
          failedCount: {$sum: {$cond: [{$eq: ['$endReason', 'failed']}, 1, 0]}},
          failedCoins: {$sum: {$cond: [{$eq: ['$endReason', 'failed']}, '$coinsCharged', 0]}},
          zeroCount: {
            $sum: {$cond: [{$and: [{$lte: ['$durationSeconds', 0]}, {$ne: ['$endReason', 'failed']}]}, 1, 0]},
          },
          zeroCoins: {
            $sum: {
              $cond: [
                {$and: [{$lte: ['$durationSeconds', 0]}, {$ne: ['$endReason', 'failed']}]},
                '$coinsCharged',
                0,
              ],
            },
          },
        },
      },
    ]),
    // All-time coins sold, and all-time coins used, for the coin reconciliation line.
    Order.aggregate([
      {$match: realPaidOrderFilter({})},
      {$group: {_id: null, coins: {$sum: {$ifNull: ['$coins', 0]}}}},
    ]),
    Call.aggregate([{$group: {_id: null, coins: {$sum: {$ifNull: ['$coinsCharged', 0]}}}}]),
    GiftTransaction.aggregate([{$group: {_id: null, coins: {$sum: {$ifNull: ['$totalCoins', 0]}}}}]),
    // Gift shares in the period (receiver / agent / admin), on the admin-rate basis.
    EarningLedger.aggregate([
      {$match: {source: 'gift', createdAt: range}},
      {
        $group: {
          _id: null,
          admin: {$sum: {$ifNull: ['$meta.adminInr', 0]}},
          agent: {$sum: {$ifNull: ['$meta.agentInr', 0]}},
          receiver: {$sum: {$ifNull: ['$meta.receiverInr', 0]}},
        },
      },
    ]),
    // Coins spent on chat messages in the period, and all-time (for the coin reconciliation).
    Message.aggregate([
      {$match: {createdAt: range, coinsCharged: {$gt: 0}}},
      {$group: {_id: null, coins: {$sum: {$ifNull: ['$coinsCharged', 0]}}}},
    ]),
    Message.aggregate([
      {$match: {coinsCharged: {$gt: 0}}},
      {$group: {_id: null, coins: {$sum: {$ifNull: ['$coinsCharged', 0]}}}},
    ]),
    // Chat shares in the period (receiver / agent / admin), on the admin-rate basis.
    EarningLedger.aggregate([
      {$match: {source: 'chat', createdAt: range}},
      {
        $group: {
          _id: null,
          admin: {$sum: {$ifNull: ['$meta.adminInr', 0]}},
          agent: {$sum: {$ifNull: ['$meta.agentInr', 0]}},
          receiver: {$sum: {$ifNull: ['$meta.receiverInr', 0]}},
        },
      },
    ]),
    // Free coins in wallets: promo and reward balances, and claimed talk-milestone rewards.
    Caller.aggregate([
      {
        $group: {
          _id: null,
          free: {$sum: {$add: [{$ifNull: ['$promoCoins', 0]}, {$ifNull: ['$rewardCoins', 0]}]}},
        },
      },
    ]),
    Caller.find({claimedTalkMilestones: {$exists: true, $ne: []}})
      .select('claimedTalkMilestones')
      .lean(),
  ]);

  const r2 = value => Math.round((Number(value) || 0) * 100) / 100;
  const coinsSold = Number(rechargeAgg[0]?.coins) || 0;
  const avgRatePerCoin = coinsSold > 0 ? recharge / coinsSold : 0;
  // Free coins are not cash owed: promo/reward balances and talk-milestone rewards (credited to the wallet).
  const milestoneCoins = milestoneCallers.reduce(
    (sum, caller) =>
      sum +
      (caller.claimedTalkMilestones || []).reduce((inner, minutes) => {
        const key = MILESTONE_COIN_KEYS[Number(minutes)];
        return inner + (key ? Number(getPlatformNumber(key)) || 0 : 0);
      }, 0),
    0,
  );
  const freeWalletCoins = Math.min(
    unusedWalletCoins,
    (Number(promoRewardAgg[0]?.free) || 0) + milestoneCoins,
  );
  const paidUnusedCoins = Math.max(0, unusedWalletCoins - freeWalletCoins);
  const unusedCash = r2(paidUnusedCoins * avgRatePerCoin);
  const usedCash = r2(recharge - unusedCash);
  const talkCash = r2(talkCoins * avgRatePerCoin);
  const giftCash = r2(giftCoins * avgRatePerCoin);

  // Talk-call cash is split by each party's share of the paid call value (admin = talk loss +
  // admin's share of the call pool). Receiver takes the rounding remainder, so the parts add up.
  const pool = poolAgg[0] || {};
  const callAdminInr = (earn.retained || 0) + (pool.admin || 0);
  const callAgentInr = pool.agent || 0;
  const callReceiverInr = pool.receiver || 0;
  const callTotalInr = callAdminInr + callAgentInr + callReceiverInr;
  const callShare = value => (callTotalInr > 0 ? value / callTotalInr : 0);
  const talkAdminCash = r2(talkCash * callShare(callAdminInr));
  const talkAgentCash = r2(talkCash * callShare(callAgentInr));
  const talkReceiverCash = r2(talkCash - talkAdminCash - talkAgentCash);
  const pct = value => r2(callShare(value) * 100);

  const giftLedger = giftLedgerAgg[0] || {};
  const giftAdminInr = giftLedger.admin || 0;
  const giftAgentInr = giftLedger.agent || 0;
  const giftReceiverInr = giftLedger.receiver || 0;
  const giftTotalInr = giftAdminInr + giftAgentInr + giftReceiverInr;
  const giftShare = value => (giftTotalInr > 0 ? value / giftTotalInr : 0);
  const giftPct = value => r2(giftShare(value) * 100);
  const giftAdminCash = r2(giftCash * giftShare(giftAdminInr));
  const giftAgentCash = r2(giftCash * giftShare(giftAgentInr));
  const giftReceiverCash = r2(giftCash - giftAdminCash - giftAgentCash);

  // Talk = calls + chat. Chat cash is split by its ledger shares, then added to the call split.
  const chatCoins = chatSpendAgg[0]?.coins || 0;
  const chatCash = r2(chatCoins * avgRatePerCoin);
  const chatLedger = chatLedgerAgg[0] || {};
  const chatAdminInr = chatLedger.admin || 0;
  const chatAgentInr = chatLedger.agent || 0;
  const chatReceiverInr = chatLedger.receiver || 0;
  const chatTotalInr = chatAdminInr + chatAgentInr + chatReceiverInr;
  const chatShare = value => (chatTotalInr > 0 ? value / chatTotalInr : 0);
  const chatAdminCash = r2(chatCash * chatShare(chatAdminInr));
  const chatAgentCash = r2(chatCash * chatShare(chatAgentInr));
  const chatReceiverCash = r2(chatCash - chatAdminCash - chatAgentCash);

  const talkAllCash = r2(talkCash + chatCash);
  const talkAdminAll = r2(talkAdminCash + chatAdminCash);
  const talkAgentAll = r2(talkAgentCash + chatAgentCash);
  const talkReceiverAll = r2(talkAllCash - talkAdminAll - talkAgentAll);
  const talkAllPct = value => (talkAllCash > 0 ? r2((value / talkAllCash) * 100) : 0);

  // Free welcome minutes are paid by the platform, not by callers. Receivers and agents still earn
  // their share from them, so the receiver total includes it.
  const freeReceiver = earn.freeReceiver || 0;
  const receiverEarnedWithFree = r2(receiverInr + freeReceiver);
  const agentEarnedTotal = r2(callAgentInr + chatAgentInr + giftAgentInr + (earn.freeAgent || 0));

  const failed = callFlagAgg[0] || {};
  const allCoinsSold = allSoldAgg[0]?.coins || 0;
  const allCoinsUsed =
    (allCallsAgg[0]?.coins || 0) + (allGiftsAgg[0]?.coins || 0) + (allChatAgg[0]?.coins || 0);

  const cashTrail = {
    cashReceived: recharge,
    coinsSold,
    avgRatePerCoin: Math.round(avgRatePerCoin * 1e6) / 1e6,
    unusedCoins: paidUnusedCoins,
    freeRewardCoins: freeWalletCoins,
    unusedCash,
    usedCash,
    // Each source with its own admin / agent / receiver split (cash). Used by the dashboard dropdown.
    bySource: {
      calls: {
        cash: talkCash,
        admin: talkAdminCash,
        agent: talkAgentCash,
        receiver: talkReceiverCash,
      },
      chat: {
        cash: chatCash,
        admin: chatAdminCash,
        agent: chatAgentCash,
        receiver: chatReceiverCash,
      },
      gifts: {
        cash: giftCash,
        admin: giftAdminCash,
        agent: giftAgentCash,
        receiver: giftReceiverCash,
      },
    },
    talk: {
      coins: talkCoins + chatCoins,
      cash: talkAllCash,
      calls: {coins: talkCoins, cash: talkCash},
      chat: {coins: chatCoins, cash: chatCash},
      admin: {cash: talkAdminAll, sharePct: talkAllPct(talkAdminAll)},
      agent: {cash: talkAgentAll, sharePct: talkAllPct(talkAgentAll)},
      receiver: {cash: talkReceiverAll, sharePct: talkAllPct(talkReceiverAll)},
    },
    gifts: {
      coins: giftCoins,
      cash: giftCash,
      // Gift cash split by each party's share of the gift value (receiver takes the rounding remainder).
      admin: {cash: giftAdminCash, sharePct: giftPct(giftAdminInr)},
      agent: {cash: giftAgentCash, sharePct: giftPct(giftAgentInr)},
      receiver: {cash: giftReceiverCash, sharePct: giftPct(giftReceiverInr)},
    },
    freeMinutes: {
      valueAtCoinRate: earn.freeMinutesValue || 0,
      receiver: freeReceiver,
      agent: earn.freeAgent || 0,
      admin: earn.freeAdmin || 0,
    },
    // Receiver earnings by source (credited in rupees at the admin rate), for the breakdown.
    receiverEarned: {
      calls: r2(callReceiverInr),
      chat: r2(chatReceiverInr),
      gifts: r2(giftReceiverInr),
      freeMinutes: r2(freeReceiver),
      total: receiverEarnedWithFree,
    },
    // Admin cash, split into talk-time loss and commission. Calls admin cash is split by the
    // talk-loss share of the calls admin value; chat and gifts admin cash is all commission.
    adminCash: (() => {
      const lossShare = callAdminInr > 0 ? (earn.retained || 0) / callAdminInr : 0;
      const talkLossCash = r2(talkAdminCash * lossShare);
      const callsCommissionCash = r2(talkAdminCash - talkLossCash);
      return {
        talkLoss: talkLossCash,
        callsCommission: callsCommissionCash,
        chatCommission: chatAdminCash,
        giftsCommission: giftAdminCash,
        total: r2(talkLossCash + callsCommissionCash + chatAdminCash + giftAdminCash),
      };
    })(),
    // Admin commission by source (paid rows only). Talk-time loss is shown separately, not in eligible.
    adminEarned: {
      calls: r2(pool.admin || 0),
      chat: r2(chatAdminInr),
      gifts: r2(giftAdminInr),
      total: r2((pool.admin || 0) + chatAdminInr + giftAdminInr),
      talkLoss: r2(earn.retained || 0),
    },
    // Agent earnings by source (credited in rupees at the admin rate), same basis as receiver.
    agentEarned: {
      calls: r2(callAgentInr),
      chat: r2(chatAgentInr),
      gifts: r2(giftAgentInr),
      freeMinutes: r2(earn.freeAgent || 0),
      total: agentEarnedTotal,
    },
    receiverTotal: {
      // Calls + gifts + free minutes, at the coin rate (same basis as the distribution lines).
      atCoinRate: receiverInr,
      withFreeMinutes: receiverEarnedWithFree,
    },
    failedCalls: {
      count: failed.failedCount || 0,
      coins: failed.failedCoins || 0,
      cash: r2((failed.failedCoins || 0) * avgRatePerCoin),
      zeroSecondCount: failed.zeroCount || 0,
      zeroSecondCoins: failed.zeroCoins || 0,
    },
    reconciliation: {
      // All-time: coins sold minus coins used should equal the coins still in wallets.
      coinsSoldAllTime: allCoinsSold,
      coinsUsedAllTime: allCoinsUsed,
      unusedWalletCoins: unusedWalletCoins,
      freeRewardCoins: freeWalletCoins,
      otherCoins: paidUnusedCoins - (allCoinsSold - allCoinsUsed),
    },
    coinRateReferenceInr: platform.finalSplit.total,
    coinsPerRupee: earn.coinsPerRupee,
  };

  return {
    period,
    from: from.toISOString(),
    cashTrail,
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
        // Same basis as the agent credit on the earnings card: calls, chat, gifts and free talk time.
        pending: agentEarnedTotal,
        tracked: false,
        note: 'Agents have no payout records yet, so the agent share for the period is shown as pending.',
      },
      receiver: {
        ...payouts.receiver,
        // Earned in the period from call and chat splits (same basis as the agent share).
        // Earned in the period from call, chat, gift and free-minute shares.
        earned: receiverEarnedWithFree,
        // Unpaid share for the period, shown the same way as the agent pending amount.
        pending: round2(Math.max(0, receiverEarnedWithFree - payouts.receiver.paid)),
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
