/**
 * Receiver withdrawal rules: eligibility, locked balance and release.
 *
 * - A receiver becomes eligible once their credited coins (ledger income)
 *   reach the threshold. Eligibility is recorded once and stays.
 * - At that moment the wallet balance is the "eligible amount". The locked
 *   share (default 20%) is held for the waiting period (default 24h). The rest
 *   (default 80%) is withdrawable straight away.
 * - Holds are released automatically when their unlock time passes.
 * - Available = wallet balance − locked holds. Withdrawals may only use
 *   available money, and the debit is an atomic conditional update.
 *
 * All numbers come from platform settings, which the admin edits.
 */
const Receiver = require('../models/Receiver');
const Withdrawal = require('../models/Withdrawal');
const EarningLedger = require('../models/EarningLedger');
const WithdrawalHold = require('../models/WithdrawalHold');
const {
  getPlatformNumber,
  updatePlatformSettings,
} = require('./platformSettings.service');
const {inrToCoins} = require('./coinValue.service');

const HOUR_MS = 60 * 60 * 1000;
/** Ledger sources that count as credited income toward eligibility. */
const INCOME_SOURCES = ['video_call', 'chat', 'gift', 'adjustment'];

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function isoOrNull(value) {
  return value ? new Date(value).toISOString() : null;
}

function httpError(message, status) {
  return Object.assign(new Error(message), {status, statusCode: status});
}

function getRules() {
  return {
    enabled: getPlatformNumber('withdrawSystemEnabled') === 1,
    thresholdCoins: getPlatformNumber('withdrawEligibilityCoins'),
    immediatePct: getPlatformNumber('withdrawImmediatePct'),
    lockedPct: getPlatformNumber('withdrawLockedPct'),
    lockHours: getPlatformNumber('withdrawLockHours'),
    minBalanceInr: getPlatformNumber('withdrawMinBalanceInr'),
  };
}

/** Admin save. Immediate + locked must equal 100 so every rupee is accounted for. */
async function updateRules(input = {}) {
  const current = getRules();
  const next = {...current};
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw httpError('Enabled must be true or false.', 400);
    next.enabled = input.enabled;
  }
  if (input.thresholdCoins !== undefined) next.thresholdCoins = Number(input.thresholdCoins);
  if (input.immediatePct !== undefined) next.immediatePct = Number(input.immediatePct);
  if (input.lockedPct !== undefined) next.lockedPct = Number(input.lockedPct);
  if (input.lockHours !== undefined) next.lockHours = Number(input.lockHours);

  if (next.immediatePct + next.lockedPct !== 100) {
    throw httpError('Immediate % and locked % must add up to 100.', 400);
  }
  try {
    await updatePlatformSettings({
      withdrawSystemEnabled: next.enabled ? 1 : 0,
      withdrawEligibilityCoins: next.thresholdCoins,
      withdrawImmediatePct: next.immediatePct,
      withdrawLockedPct: next.lockedPct,
      withdrawLockHours: next.lockHours,
    });
  } catch (err) {
    throw httpError(err.message, err.status || 400);
  }
  return getRules();
}

/** Credited income in coins: the sum of income ledger rows for the receiver. */
async function creditedCoinsOf(receiverId) {
  const [row] = await EarningLedger.aggregate([
    {$match: {receiverId, source: {$in: INCOME_SOURCES}}},
    {$group: {_id: null, total: {$sum: '$coins'}}},
  ]);
  return Math.round(Number(row?.total) || 0);
}

/** Keeps Receiver.lockedBalanceInr equal to the sum of locked holds (no drift). */
async function recomputeLocked(receiverId) {
  const [row] = await WithdrawalHold.aggregate([
    {$match: {receiverId, status: 'locked'}},
    {$group: {_id: null, total: {$sum: '$amountInr'}}},
  ]);
  const locked = round2(row?.total || 0);
  await Receiver.updateOne({id: receiverId}, {$set: {lockedBalanceInr: locked}});
  return locked;
}

/**
 * Records first eligibility once. Safe to call repeatedly: it only does
 * anything when the receiver is not yet eligible and has reached the threshold.
 */
async function ensureEligibility(receiverId, now = new Date()) {
  const rules = getRules();
  if (!rules.enabled) return false;

  const receiver = await Receiver.findOne({id: receiverId})
    .select('withdrawalEligibleAt walletBalance')
    .lean();
  if (!receiver) return false;
  if (receiver.withdrawalEligibleAt) return true;

  const credited = await creditedCoinsOf(receiverId);
  if (credited < rules.thresholdCoins) return false;

  const eligibleAmountInr = round2(Math.max(0, Number(receiver.walletBalance) || 0));
  // Atomic claim: only one caller records the first eligibility.
  const claim = await Receiver.updateOne(
    {id: receiverId, withdrawalEligibleAt: null},
    {$set: {withdrawalEligibleAt: now, withdrawalEligibleAmountInr: eligibleAmountInr}},
  );
  if (!claim.modifiedCount) return true;

  const lockedInr = round2((eligibleAmountInr * rules.lockedPct) / 100);
  if (lockedInr > 0) {
    await WithdrawalHold.create({
      receiverId,
      reason: 'first_eligibility',
      amountInr: lockedInr,
      eligibleAmountInr,
      status: 'locked',
      unlockAt: new Date(now.getTime() + rules.lockHours * HOUR_MS),
    });
    await recomputeLocked(receiverId);
  }

  try {
    const notificationService = require('./notification.service');
    await notificationService.createForReceiver({
      receiverId,
      type: 'withdraw_eligible',
      title: 'Withdrawal unlocked',
      body: `You can now withdraw. ₹${round2(eligibleAmountInr - lockedInr).toLocaleString('en-IN')} is available now and ₹${lockedInr.toLocaleString('en-IN')} unlocks in ${rules.lockHours} hours.`,
      data: {eligibleAmountInr, lockedInr},
    });
  } catch {
    /* notification is optional */
  }
  return true;
}

/** Releases holds whose unlock time has passed. Returns how many were released. */
async function releaseDueHolds(now = new Date(), receiverId = null) {
  const query = {status: 'locked', unlockAt: {$lte: now}};
  if (receiverId) query.receiverId = receiverId;
  const due = await WithdrawalHold.find(query).limit(500).lean();

  let released = 0;
  const touched = new Set();
  for (const hold of due) {
    const result = await WithdrawalHold.updateOne(
      {id: hold.id, status: 'locked'},
      {$set: {status: 'released', releasedAt: now}},
    );
    if (!result.modifiedCount) continue;
    released += 1;
    touched.add(hold.receiverId);
    try {
      const notificationService = require('./notification.service');
      await notificationService.createForReceiver({
        receiverId: hold.receiverId,
        type: 'withdraw_unlocked_balance',
        title: 'Balance available',
        body: `₹${round2(hold.amountInr).toLocaleString('en-IN')} is now available to withdraw.`,
        data: {amountInr: hold.amountInr, holdId: hold.id},
      });
    } catch {
      /* notification is optional */
    }
  }
  for (const id of touched) {
    await recomputeLocked(id);
  }
  return released;
}

/** Receiver-facing state. Runs the time-based steps first so the numbers are current. */
async function getReceiverState(receiverId, now = new Date()) {
  await releaseDueHolds(now, receiverId);
  await ensureEligibility(receiverId, now);

  const rules = getRules();
  const receiver = await Receiver.findOne({id: receiverId})
    .select('walletBalance lockedBalanceInr withdrawalEligibleAt withdrawalEligibleAmountInr')
    .lean();
  if (!receiver) return null;

  const credited = await creditedCoinsOf(receiverId);
  const walletInr = round2(Math.max(0, Number(receiver.walletBalance) || 0));
  const lockedInr = round2(Math.max(0, Number(receiver.lockedBalanceInr) || 0));
  const availableInr = round2(Math.max(0, walletInr - lockedInr));
  const eligible = Boolean(receiver.withdrawalEligibleAt);

  const holds = await WithdrawalHold.find({receiverId, status: 'locked'})
    .sort({unlockAt: 1})
    .lean();
  const nextUnlockAt = holds[0]?.unlockAt || null;

  const maxWithdrawableInr =
    rules.enabled && eligible
      ? Math.max(0, Math.round(availableInr - rules.minBalanceInr))
      : 0;

  return {
    enabled: rules.enabled,
    eligible,
    eligibleAt: isoOrNull(receiver.withdrawalEligibleAt),
    eligibleAmountInr: round2(receiver.withdrawalEligibleAmountInr || 0),
    thresholdCoins: rules.thresholdCoins,
    creditedCoins: credited,
    remainingCoins: Math.max(0, rules.thresholdCoins - credited),
    progressPct: rules.thresholdCoins > 0
      ? Math.min(100, Math.round((credited / rules.thresholdCoins) * 100))
      : 100,
    walletBalanceInr: walletInr,
    walletBalanceCoins: inrToCoins(walletInr),
    lockedInr,
    lockedCoins: inrToCoins(lockedInr),
    availableInr,
    availableCoins: inrToCoins(availableInr),
    immediatePct: rules.immediatePct,
    lockedPct: rules.lockedPct,
    lockHours: rules.lockHours,
    minBalanceInr: rules.minBalanceInr,
    nextUnlockAt: isoOrNull(nextUnlockAt),
    nextUnlockInSeconds: nextUnlockAt
      ? Math.max(0, Math.floor((new Date(nextUnlockAt).getTime() - now.getTime()) / 1000))
      : 0,
    holds: holds.map(hold => ({
      id: hold.id,
      amountInr: round2(hold.amountInr),
      amountCoins: inrToCoins(hold.amountInr),
      unlockAt: isoOrNull(hold.unlockAt),
      remainingSeconds: Math.max(0, Math.floor((new Date(hold.unlockAt).getTime() - now.getTime()) / 1000)),
    })),
    maxWithdrawableInr,
  };
}

/**
 * Checks everything needed before a withdrawal is created. Returns an error
 * object, or null when the receiver may withdraw `amountInr`.
 */
async function checkWithdrawalAllowed(receiverId, amountInr, now = new Date()) {
  const state = await getReceiverState(receiverId, now);
  if (!state) return {message: 'Receiver not found.', status: 404};
  if (!state.enabled) {
    return {message: 'Withdrawals are currently turned off.', status: 403};
  }
  if (!state.eligible) {
    return {
      message: `Withdrawals unlock after ${state.thresholdCoins.toLocaleString('en-IN')} coins of earnings. You have ${state.creditedCoins.toLocaleString('en-IN')} so far.`,
      status: 403,
    };
  }
  if (amountInr > state.maxWithdrawableInr) {
    return {
      message: `You can withdraw up to ₹${state.maxWithdrawableInr.toLocaleString('en-IN')} right now (₹${state.minBalanceInr} must remain).`,
      status: 400,
      state,
    };
  }
  return null;
}

/**
 * Admin list: one row per receiver with eligibility, balances and totals.
 * Filter: eligible | not_eligible | locked.
 */
async function listReceiverStatus({search = '', filter = '', page = 1, limit = 25} = {}) {
  const rules = getRules();
  const perPage = Math.min(100, Math.max(1, Number(limit) || 25));
  const pageNum = Math.max(1, Number(page) || 1);
  const query = {};
  const term = String(search || '').trim();
  if (term) {
    query.name = {$regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i'};
  }
  if (filter === 'eligible') query.withdrawalEligibleAt = {$ne: null};
  if (filter === 'not_eligible') query.withdrawalEligibleAt = null;
  if (filter === 'locked') query.lockedBalanceInr = {$gt: 0};

  const [total, receivers] = await Promise.all([
    Receiver.countDocuments(query),
    Receiver.find(query)
      .select('id name walletBalance lockedBalanceInr withdrawalEligibleAt withdrawalEligibleAmountInr')
      .sort({walletBalance: -1})
      .skip((pageNum - 1) * perPage)
      .limit(perPage)
      .lean(),
  ]);

  const ids = receivers.map(r => r.id);
  const [creditedRows, holdRows, withdrawnRows] = await Promise.all([
    EarningLedger.aggregate([
      {$match: {receiverId: {$in: ids}, source: {$in: INCOME_SOURCES}}},
      {$group: {_id: '$receiverId', coins: {$sum: '$coins'}}},
    ]),
    WithdrawalHold.aggregate([
      {$match: {receiverId: {$in: ids}, status: 'locked'}},
      {$group: {_id: '$receiverId', nextUnlockAt: {$min: '$unlockAt'}}},
    ]),
    Withdrawal.aggregate([
      {$match: {receiverId: {$in: ids}, status: {$in: ['paid', 'pending_review']}}},
      {$group: {_id: '$receiverId', amountInr: {$sum: '$amountInr'}, lastAt: {$max: '$createdAt'}}},
    ]),
  ]);
  const credited = new Map(creditedRows.map(r => [r._id, Math.round(r.coins || 0)]));
  const holds = new Map(holdRows.map(r => [r._id, r.nextUnlockAt]));
  const withdrawn = new Map(withdrawnRows.map(r => [r._id, r]));

  const items = receivers.map(r => {
    const creditedCoins = credited.get(r.id) || 0;
    const eligible = Boolean(r.withdrawalEligibleAt) || creditedCoins >= rules.thresholdCoins;
    const walletInr = round2(Math.max(0, Number(r.walletBalance) || 0));
    const lockedInr = round2(Math.max(0, Number(r.lockedBalanceInr) || 0));
    const totals = withdrawn.get(r.id);
    return {
      receiverId: r.id,
      name: r.name || '',
      creditedCoins,
      thresholdCoins: rules.thresholdCoins,
      eligible,
      eligibleAt: isoOrNull(r.withdrawalEligibleAt),
      walletBalanceInr: walletInr,
      lockedInr,
      availableInr: round2(Math.max(0, walletInr - lockedInr)),
      nextUnlockAt: isoOrNull(holds.get(r.id)),
      withdrawnInr: round2(totals?.amountInr || 0),
      lastWithdrawalAt: isoOrNull(totals?.lastAt),
    };
  });

  return {total, page: pageNum, limit: perPage, items};
}

/** Admin detail: current state plus every hold and withdrawal for one receiver. */
async function getReceiverDetail(receiverId) {
  const state = await getReceiverState(receiverId);
  if (!state) return null;
  const [receiver, holds, withdrawals] = await Promise.all([
    Receiver.findOne({id: receiverId}).select('name').lean(),
    WithdrawalHold.find({receiverId}).sort({createdAt: -1}).limit(100).lean(),
    Withdrawal.find({receiverId}).sort({createdAt: -1}).limit(100).lean(),
  ]);
  return {
    receiver: {id: receiverId, name: receiver?.name || ''},
    state,
    holds: holds.map(h => ({
      id: h.id,
      amountInr: round2(h.amountInr),
      amountCoins: inrToCoins(h.amountInr),
      status: h.status,
      unlockAt: isoOrNull(h.unlockAt),
      releasedAt: isoOrNull(h.releasedAt),
      createdAt: isoOrNull(h.createdAt),
    })),
    withdrawals: withdrawals.map(w => ({
      id: w.id,
      amountInr: round2(w.amountInr),
      netInr: round2(w.netInr),
      status: w.status,
      utr: w.utr || '',
      createdAt: isoOrNull(w.createdAt),
      paidAt: isoOrNull(w.paidAt),
    })),
  };
}

module.exports = {
  getRules,
  updateRules,
  creditedCoinsOf,
  ensureEligibility,
  releaseDueHolds,
  getReceiverState,
  checkWithdrawalAllowed,
  listReceiverStatus,
  getReceiverDetail,
  recomputeLocked,
  round2,
};
