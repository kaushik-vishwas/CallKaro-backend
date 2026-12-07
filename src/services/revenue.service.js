const EarningLedger = require('../models/EarningLedger');

/** Orders that really were paid: status paid and not a Razorpay test payment. */
function realPaidOrderFilter(extra = {}) {
  return {
    status: 'paid',
    razorpayPaymentId: {
      $type: 'string',
      $ne: '',
      $not: /^pay_test_/i,
    },
    ...extra,
  };
}

/**
 * Removes ledger rows for free welcome minutes (billed minute number within the
 * call's welcomeMinutesUsed). Nobody paid for those minutes.
 */
function freeRowFilterStages() {
  return [
    {$lookup: {from: 'calls', localField: 'referenceId', foreignField: 'id', as: 'call'}},
    {$addFields: {call: {$arrayElemAt: ['$call', 0]}}},
    {$match: {$expr: {$not: [{$and: [
      {$eq: ['$source', 'video_call']},
      {$lte: [{$ifNull: ['$meta.billedMinutes', 0]}, {$ifNull: ['$call.welcomeMinutesUsed', 0]}]},
]}]}}},
  ];
}

/**
 * Gross revenue = what customers paid, before the admin split.
 * Each earning ledger row stores it as meta.grossInr when credited.
 */
function ledgerMatch({from, to} = {}) {
  const match = {
    source: {$ne: 'withdrawal'},
    'meta.grossInr': {$gt: 0},
  };
  if (from || to) {
    match.createdAt = {};
    if (from) match.createdAt.$gte = from;
    if (to) match.createdAt.$lt = to;
  }
  return match;
}

/** Map receiverId -> gross INR, optionally limited to receiverIds and a date window. */
async function grossByReceiver({receiverIds, from, to} = {}) {
  const match = ledgerMatch({from, to});
  if (receiverIds) {
    if (receiverIds.length === 0) return new Map();
    match.receiverId = {$in: receiverIds};
  }
  const rows = await EarningLedger.aggregate([
    {$match: match},
    ...freeRowFilterStages(),
    {$group: {_id: '$receiverId', gross: {$sum: '$meta.grossInr'}}},
  ]);
  return new Map(rows.map(row => [row._id, Number(row.gross) || 0]));
}

/** Total gross INR across all receivers, optionally within a date window. */
async function grossTotal({from, to} = {}) {
  const rows = await EarningLedger.aggregate([
    {$match: ledgerMatch({from, to})},
    ...freeRowFilterStages(),
    {$group: {_id: null, gross: {$sum: '$meta.grossInr'}}},
  ]);
  return Number(rows[0]?.gross) || 0;
}

/** Gross INR for a set of receivers within a date window (sum of grossByReceiver). */
async function grossSum({receiverIds, from, to} = {}) {
  const map = await grossByReceiver({receiverIds, from, to});
  return [...map.values()].reduce((sum, value) => sum + value, 0);
}

/**
 * Gross INR per calendar month (India time) for the last `months` months, oldest first.
 * Returns [{month: 'Jun', value}].
 */
async function monthlyGrossTrend({receiverIds, months = 6} = {}) {
  const now = new Date();
  const firstMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const rows = await EarningLedger.aggregate([
    {
      $match: {
        ...ledgerMatch({from: firstMonth}),
        receiverId: {$in: receiverIds},
      },
    },
    ...freeRowFilterStages(),
    {
      $group: {
        _id: {$dateToString: {format: '%Y-%m', date: '$createdAt', timezone: 'Asia/Kolkata'}},
        gross: {$sum: '$meta.grossInr'},
      },
    },
  ]);
  const byMonth = new Map(rows.map(row => [row._id, Number(row.gross) || 0]));

  const trend = [];
  for (let i = months - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 15));
    const key = d.toLocaleDateString('en-CA', {timeZone: 'Asia/Kolkata'}).slice(0, 7);
    trend.push({
      month: d.toLocaleString('en-US', {month: 'short', timeZone: 'Asia/Kolkata'}),
      value: Math.round(byMonth.get(key) || 0),
    });
  }
  return trend;
}

/**
 * Pipeline stages for admin earnings from PAID minutes only.
 * Free welcome minutes still create ledger rows (the receiver and admin split is
 * credited), but the caller paid nothing for them, so they are excluded.
 * A ledger row is free when its billed-minute number is within the call's
 * welcomeMinutesUsed.
 */
function paidAdminShareStages({from} = {}) {
  const match = {source: {$ne: 'withdrawal'}, 'meta.adminInr': {$gt: 0}};
  if (from) match.createdAt = {$gte: from};
  return [
    {$match: match},
    {$lookup: {from: 'calls', localField: 'referenceId', foreignField: 'id', as: 'call'}},
    {$addFields: {call: {$arrayElemAt: ['$call', 0]}}},
    {$match: {$expr: {$not: [{$and: [
      {$eq: ['$source', 'video_call']},
      {$lte: [{$ifNull: ['$meta.billedMinutes', 0]}, {$ifNull: ['$call.welcomeMinutesUsed', 0]}]},
    ]}]}}},
  ];
}

/**
 * Financial totals for the admin dashboard cards, from `since` onward.
 * - commission: admin share of every split (free minutes included).
 * - retainedCoins: caller-spent coins not credited to the receiver pool.
 * - withdrawalFees: fees on paid withdrawals.
 * - freeTalkInr: welcome minutes valued at the caller rate (what they would have cost).
 * - promoInr: free talk + promo/reward coins used on calls + recharge bonus coins.
 */
async function financialTotals(since) {
  const Call = require('../models/Call');
  const Withdrawal = require('../models/Withdrawal');
  const Order = require('../models/Order');
  const {inrToCoins: toCoins} = require('./coinValue.service');

  const [commissionAgg, callAgg, withdrawalAgg, orderAgg] = await Promise.all([
    EarningLedger.aggregate([
      ...paidAdminShareStages({from: since}),
      {$group: {_id: null, total: {$sum: '$meta.adminInr'}}},
    ]),
    Call.aggregate([
      {$match: {status: 'ended', createdAt: {$gte: since}}},
      {$group: {
        _id: null,
        retainedCoins: {$sum: {$max: [0, {$subtract: [{$ifNull: ['$coinsCharged', 0]}, {$ifNull: ['$receiverCoinsCredited', 0]}]}]}},
        freeMinutesCoins: {$sum: {$multiply: [{$ifNull: ['$welcomeMinutesUsed', 0]}, {$ifNull: ['$coinRatePerMinute', 0]}]}},
        receiverFreeCoins: {$sum: {$multiply: [{$ifNull: ['$welcomeMinutesUsed', 0]}, {$ifNull: ['$receiverCoinsPerMinute', 0]}]}},
        promoCoins: {$sum: {$ifNull: ['$promoCoinsUsed', 0]}},
        rewardCoins: {$sum: {$ifNull: ['$rewardCoinsUsed', 0]}},
      }},
    ]),
    Withdrawal.aggregate([
      {$match: {status: 'paid', createdAt: {$gte: since}}},
      {$group: {_id: null, fees: {$sum: {$ifNull: ['$feeInr', 0]}}}},
    ]),
    Order.aggregate([
      {$match: realPaidOrderFilter({createdAt: {$gte: since}})},
      {$group: {_id: null, bonus: {$sum: {$ifNull: ['$bonusCoins', 0]}}, recharged: {$sum: {$ifNull: ['$coins', 0]}}}},
    ]),
  ]);

  const call = callAgg[0] || {};
  const freeTalkCoins = Math.round(call.freeMinutesCoins || 0);
  const receiverFreeCoins = Math.round(call.receiverFreeCoins || 0);
  const promoCallCoins = (call.promoCoins || 0) + (call.rewardCoins || 0);
  const bonusCoins = orderAgg[0]?.bonus || 0;
  return {
    commission: toCoins(Number(commissionAgg[0]?.total) || 0),
    retainedCoins: Math.round(call.retainedCoins || 0),
    withdrawalFees: toCoins(Number(withdrawalAgg[0]?.fees) || 0),
    freeTalkCoins,
    receiverFreeCoins,
    rechargedCoins: Math.round(orderAgg[0]?.recharged || 0),
    promoCoins: freeTalkCoins + promoCallCoins + bonusCoins,
  };
}
/**
 * Admin Earnings page: every scenario in rupees for the window starting at `since`.
 * Paid figures leave out free welcome minutes. Free figures are all rows minus paid rows.
 */
async function adminEarningsSummary(since) {
  const Order = require('../models/Order');
  const {coinsToInr, getCoinsPerRupee} = require('./coinValue.service');

  const match = ledgerMatch({from: since});
  const sums = [
    {$group: {
      _id: null,
      gross: {$sum: '$meta.grossInr'},
      receiver: {$sum: '$meta.receiverInr'},
      agent: {$sum: '$meta.agentInr'},
      admin: {$sum: '$meta.adminInr'},
    }},
  ];
  const [allAgg, paidAgg, fin, rechargeAgg] = await Promise.all([
    EarningLedger.aggregate([{$match: match}, ...sums]),
    EarningLedger.aggregate([{$match: match}, ...freeRowFilterStages(), ...sums]),
    financialTotals(since),
    Order.aggregate([
      {$match: realPaidOrderFilter({createdAt: {$gte: since}})},
      {$group: {_id: null, amount: {$sum: {$ifNull: ['$amount', 0]}}}},
    ]),
  ]);

  const all = allAgg[0] || {};
  const paid = paidAgg[0] || {};
  const round2 = n => Math.round(n * 100) / 100;
  const actualAdmin = round2(paid.admin || 0);
  const commissionAll = round2(all.admin || 0);
  const freeReceiver = round2((all.receiver || 0) - (paid.receiver || 0));
  const freeAgent = round2((all.agent || 0) - (paid.agent || 0));
  const retained = round2(coinsToInr(fin.retainedCoins));
  const withdrawalFees = round2(coinsToInr(fin.withdrawalFees));
  return {
    actualAdmin,
    commissionAll,
    freeAdmin: round2(commissionAll - actualAdmin),
    retained,
    withdrawalFees,
    freeReceiver,
    freeAgent,
    freeMinutesValue: round2(coinsToInr(fin.freeTalkCoins)),
    paidGross: round2(paid.gross || 0),
    allGross: round2(all.gross || 0),
    freeGross: round2((all.gross || 0) - (paid.gross || 0)),
    rechargePaid: round2(rechargeAgg[0]?.amount || 0),
    rechargedCoins: fin.rechargedCoins,
    coinsPerRupee: getCoinsPerRupee(),
    // Headline = admin commission on paid rows, the same figure the admin dashboard shows.
    // The other lines (retained, fees, free-minute payouts) are breakdown only.
    netAdmin: actualAdmin,
  };
}

module.exports = {
  adminEarningsSummary,
  freeRowFilterStages,
  financialTotals,
  paidAdminShareStages,
  realPaidOrderFilter,
  grossByReceiver,
  grossTotal,
  grossSum,
  monthlyGrossTrend,
};
