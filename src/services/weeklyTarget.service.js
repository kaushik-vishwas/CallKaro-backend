/**
 * Weekly coin targets (company → receiver, no agent).
 *
 * Rules:
 * - achievedCoins = sum of totalCoins of gifts received in the IST window
 *   [startDate 00:00, endDate 23:59:59.999] (failed gift credits excluded).
 * - eligible = achievedCoins >= targetCoins.
 * - giftValueInr = coinsToInr(achievedCoins); rewardInr = giftValueInr × rewardPercent.
 * - Reward is credited ONCE, after the window ends (settleDueTargets), so the
 *   amount is final. Crediting is claim-guarded, so it cannot double-credit.
 */
const crypto = require('crypto');
const WeeklyTarget = require('../models/WeeklyTarget');
const WeeklyTargetProgress = require('../models/WeeklyTargetProgress');
const GiftTransaction = require('../models/GiftTransaction');
const Receiver = require('../models/Receiver');
const EarningLedger = require('../models/EarningLedger');
const {coinsToInr} = require('./earnings.service');

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_DAYS = 31;
const MAX_TARGET_COINS = 10_000_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function httpError(message, status = 400) {
  return Object.assign(new Error(message), {status});
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** YYYY-MM-DD of an instant, as an IST calendar day. */
function istDay(date = new Date()) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Instant of 00:00 IST on a YYYY-MM-DD day. IST has no DST, so a fixed offset is exact. */
function istDayStartMs(ymd) {
  return Date.parse(`${ymd}T00:00:00+05:30`);
}

/** [startMs, endMs) covering the target's IST days, both ends inclusive of the days. */
function windowBounds(target) {
  const startMs = istDayStartMs(target.startDate);
  const endMs = istDayStartMs(target.endDate) + DAY_MS;
  return [startMs, endMs];
}

function inWindowToday(target, today) {
  return target.startDate <= today && today <= target.endDate;
}

function parseDay(value, label) {
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(istDayStartMs(value))) {
    throw httpError(`${label} must be a date in YYYY-MM-DD format.`);
  }
  return value;
}

function uniqueStrings(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(v => String(v || '').trim()).filter(Boolean))];
}

/** Validates and normalises a create/update payload merged over the current values. */
async function normalizeInput(input, current = {}) {
  const merged = {...current, ...input};

  const name = String(merged.name || '').trim();
  if (!name || name.length > 80) throw httpError('Name is required (max 80 characters).');

  const targetCoins = Number(merged.targetCoins);
  if (!Number.isInteger(targetCoins) || targetCoins < 1 || targetCoins > MAX_TARGET_COINS) {
    throw httpError(`Target coins must be a whole number from 1 to ${MAX_TARGET_COINS}.`);
  }

  const rewardPercent = merged.rewardPercent === undefined || merged.rewardPercent === ''
    ? 35
    : Number(merged.rewardPercent);
  if (!Number.isFinite(rewardPercent) || rewardPercent < 0 || rewardPercent > 100) {
    throw httpError('Reward percent must be between 0 and 100.');
  }

  const startDate = parseDay(merged.startDate, 'Start date');
  const endDate = parseDay(merged.endDate, 'End date');
  const spanDays = Math.round((istDayStartMs(endDate) - istDayStartMs(startDate)) / DAY_MS) + 1;
  if (spanDays < 1) throw httpError('End date must be on or after the start date.');
  if (spanDays > MAX_WINDOW_DAYS) throw httpError(`A target window can be at most ${MAX_WINDOW_DAYS} days.`);

  const assignAll = merged.assignAll === true || merged.assignAll === 'true';
  const receiverIds = assignAll ? [] : uniqueStrings(merged.receiverIds);
  if (!assignAll) {
    if (receiverIds.length === 0) throw httpError('Select at least one receiver, or assign to all receivers.');
    const found = await Receiver.countDocuments({id: {$in: receiverIds}});
    if (found !== receiverIds.length) throw httpError('One or more selected receivers do not exist.');
  }

  const status = merged.status === undefined ? 'active' : merged.status;
  if (!['active', 'inactive'].includes(status)) throw httpError('Status must be active or inactive.');

  return {name, targetCoins, rewardPercent, startDate, endDate, assignAll, receiverIds, status};
}

/** Receivers a target applies to. */
async function applicableReceiverIds(target) {
  if (target.assignAll) {
    return Receiver.find({status: 'active'}).distinct('id');
  }
  return target.receiverIds || [];
}

/** Sums gift coins per receiver inside the target window. */
async function giftCoinsByReceiver(target, receiverIds) {
  const [startMs, endMs] = windowBounds(target);
  const match = {
    createdAt: {$gte: new Date(startMs), $lt: new Date(endMs)},
    creditStatus: {$ne: 'failed'},
    receiverId: {$in: receiverIds},
  };
  const rows = await GiftTransaction.aggregate([
    {$match: match},
    {$group: {_id: '$receiverId', coins: {$sum: '$totalCoins'}}},
  ]);
  return new Map(rows.map(row => [row._id, row.coins]));
}

/**
 * Recomputes progress for the given receivers and upserts their rows.
 * Rows for receivers with no gifts are written with zeros.
 */
async function computeProgress(target, receiverIds, now = new Date()) {
  if (!receiverIds.length) return;
  const coinsMap = await giftCoinsByReceiver(target, receiverIds);

  const ops = receiverIds.map(receiverId => {
    const achievedCoins = Math.round(coinsMap.get(receiverId) || 0);
    const giftValueInr = round2(coinsToInr(achievedCoins));
    const rewardInr = round2((giftValueInr * target.rewardPercent) / 100);
    const eligible = achievedCoins >= target.targetCoins;
    return {
      updateOne: {
        filter: {targetId: target.id, receiverId},
        update: {
          $set: {achievedCoins, giftValueInr, rewardInr, eligible, lastSyncedAt: now},
          $setOnInsert: {id: `WTP-${crypto.randomUUID()}`, targetId: target.id, receiverId},
        },
        upsert: true,
      },
    };
  });
  await WeeklyTargetProgress.bulkWrite(ops, {ordered: false});

  // Eligible rows move from 'none' to 'pending'; settled rows are never touched.
  await WeeklyTargetProgress.updateMany(
    {targetId: target.id, receiverId: {$in: receiverIds}, eligible: true, rewardStatus: 'none'},
    {$set: {rewardStatus: 'pending'}},
  );
}

/**
 * Called after a gift is credited: refreshes the receiver's progress for
 * every target whose window contains today. Never throws into the gift flow.
 */
async function syncReceiver(receiverId, now = new Date()) {
  const today = istDay(now);
  const targets = await WeeklyTarget.find({
    status: 'active',
    startDate: {$lte: today},
    endDate: {$gte: today},
    $or: [{assignAll: true}, {receiverIds: receiverId}],
  }).lean();
  for (const target of targets) {
    await computeProgress(target, [receiverId], now);
  }
}

/**
 * Credits one pending reward exactly once. Claim (pending → processing) is an
 * atomic update, so concurrent runs cannot both credit the same row.
 */
async function creditReward(progressId, now = new Date()) {
  const claimed = await WeeklyTargetProgress.findOneAndUpdate(
    {id: progressId, rewardStatus: 'pending'},
    {$set: {rewardStatus: 'processing'}},
    {new: true},
  ).lean();
  if (!claimed) return null;

  try {
    const amount = round2(claimed.rewardInr);
    if (amount > 0) {
      await Receiver.updateOne(
        {id: claimed.receiverId},
        {$inc: {walletBalance: amount, earnings: amount}},
      );
      await EarningLedger.create({
        receiverId: claimed.receiverId,
        source: 'weekly_target',
        coins: 0,
        amountInr: amount,
        referenceId: claimed.id,
        meta: {
          targetId: claimed.targetId,
          achievedCoins: claimed.achievedCoins,
          giftValueInr: claimed.giftValueInr,
          rewardInr: amount,
        },
      });
    }
    await WeeklyTargetProgress.updateOne(
      {id: progressId},
      {$set: {rewardStatus: 'credited', rewardCreditedAt: now}},
    );
    return {receiverId: claimed.receiverId, amountInr: amount};
  } catch (error) {
    // Wallet may already be credited if the failure came after it; leave
    // 'processing' so the row is flagged for manual review instead of re-credited.
    console.error('[weeklyTarget.creditReward] failed for', progressId, error?.message || error);
    throw error;
  }
}

/**
 * Settles windows that have ended: freezes final numbers, then credits each
 * eligible receiver once. Safe to run repeatedly.
 */
async function settleDueTargets(now = new Date()) {
  const today = istDay(now);
  const due = await WeeklyTarget.find({
    status: 'active',
    endDate: {$lt: today},
    settledAt: null,
  }).lean();

  let credited = 0;
  for (const target of due) {
    const receiverIds = await applicableReceiverIds(target);
    await computeProgress(target, receiverIds, now);
    const pending = await WeeklyTargetProgress.find({
      targetId: target.id,
      rewardStatus: 'pending',
    }).select('id').lean();
    for (const row of pending) {
      const result = await creditReward(row.id, now).catch(() => null);
      if (result) credited += 1;
    }
    await WeeklyTarget.updateOne({id: target.id}, {$set: {settledAt: now}});
  }
  return {targetsSettled: due.length, rewardsCredited: credited};
}

function toTargetItem(target) {
  return {
    id: target.id,
    name: target.name,
    targetCoins: target.targetCoins,
    rewardPercent: target.rewardPercent,
    startDate: target.startDate,
    endDate: target.endDate,
    assignAll: target.assignAll,
    receiverIds: target.receiverIds || [],
    status: target.status,
    settledAt: target.settledAt || null,
    createdAt: target.createdAt,
    updatedAt: target.updatedAt,
  };
}

async function listTargets() {
  const rows = await WeeklyTarget.find().sort({startDate: -1, createdAt: -1}).lean();
  const activeReceiverCount = await Receiver.countDocuments({status: 'active'});
  return rows.map(row => ({
    ...toTargetItem(row),
    receiverCount: row.assignAll ? activeReceiverCount : (row.receiverIds || []).length,
  }));
}

async function createTarget(input = {}) {
  const data = await normalizeInput(input);
  const target = await WeeklyTarget.create({id: `WT-${crypto.randomUUID()}`, ...data});
  return toTargetItem(target);
}

async function updateTarget(id, input = {}) {
  const current = await WeeklyTarget.findOne({id}).lean();
  if (!current) return null;
  const data = await normalizeInput(input, {
    ...current,
    receiverIds: input.receiverIds ?? current.receiverIds,
  });
  // A changed window or target re-opens settlement for this target.
  const updated = await WeeklyTarget.findOneAndUpdate(
    {id},
    {$set: {...data, settledAt: null}},
    {new: true},
  ).lean();
  return toTargetItem(updated);
}

/** Receiver-wise report for one target. Recomputes live progress first. */
async function getTargetReport(id, now = new Date()) {
  const target = await WeeklyTarget.findOne({id}).lean();
  if (!target) return null;

  const receiverIds = await applicableReceiverIds(target);
  await computeProgress(target, receiverIds, now);

  const rows = await WeeklyTargetProgress.find({
    targetId: id,
    receiverId: {$in: receiverIds},
  }).lean();
  const names = new Map(
    (await Receiver.find({id: {$in: receiverIds}}).select('id name').lean()).map(r => [r.id, r.name]),
  );

  const items = rows
    .map(row => {
      const completionPercent = Math.min(100, round2((row.achievedCoins / target.targetCoins) * 100));
      return {
        receiverId: row.receiverId,
        receiverName: names.get(row.receiverId) || '',
        targetCoins: target.targetCoins,
        achievedCoins: row.achievedCoins,
        completionPercent,
        totalGiftValueInr: row.giftValueInr,
        receiverRewardInr: row.rewardInr,
        companyShareInr: round2(row.giftValueInr - row.rewardInr),
        eligible: row.eligible,
        rewardStatus: row.rewardStatus,
        rewardCreditedAt: row.rewardCreditedAt,
      };
    })
    .sort((a, b) => b.achievedCoins - a.achievedCoins);

  const totals = items.reduce(
    (acc, item) => {
      acc.totalGiftValueInr += item.totalGiftValueInr;
      acc.receiverRewardInr += item.receiverRewardInr;
      acc.companyShareInr += item.companyShareInr;
      if (item.eligible) acc.eligibleCount += 1;
      if (item.rewardStatus === 'credited') acc.creditedCount += 1;
      if (item.rewardStatus === 'pending' || item.rewardStatus === 'processing') acc.pendingCount += 1;
      return acc;
    },
    {totalGiftValueInr: 0, receiverRewardInr: 0, companyShareInr: 0, eligibleCount: 0, creditedCount: 0, pendingCount: 0},
  );
  for (const key of ['totalGiftValueInr', 'receiverRewardInr', 'companyShareInr']) {
    totals[key] = round2(totals[key]);
  }

  return {target: toTargetItem(target), totals, items};
}

/** Receiver app view: current and upcoming targets that apply to this receiver. */
async function getReceiverView(receiverId, now = new Date()) {
  const today = istDay(now);
  const targets = await WeeklyTarget.find({
    status: 'active',
    endDate: {$gte: today},
    $or: [{assignAll: true}, {receiverIds: receiverId}],
  }).sort({startDate: 1}).lean();

  const views = [];
  for (const target of targets) {
    await computeProgress(target, [receiverId], now);
    const row = await WeeklyTargetProgress.findOne({targetId: target.id, receiverId}).lean();
    const achieved = row?.achievedCoins || 0;
    const rewardStatus = row?.rewardStatus || 'none';
    const windowState = inWindowToday(target, today) ? 'current' : 'upcoming';

    let eligibilityStatus = 'not_eligible';
    if (rewardStatus === 'credited') eligibilityStatus = 'credited';
    else if (row?.eligible) eligibilityStatus = 'eligible';

    views.push({
      id: target.id,
      name: target.name,
      windowState,
      startDate: target.startDate,
      endDate: target.endDate,
      targetCoins: target.targetCoins,
      rewardPercent: target.rewardPercent,
      achievedCoins: achieved,
      remainingCoins: Math.max(0, target.targetCoins - achieved),
      completionPercent: Math.min(100, round2((achieved / target.targetCoins) * 100)),
      giftValueInr: row?.giftValueInr || 0,
      expectedRewardInr: row?.rewardInr || 0,
      eligibilityStatus,
      rewardStatus,
      rewardCreditedAt: row?.rewardCreditedAt || null,
    });
  }
  return {today, targets: views};
}

module.exports = {
  istDay,
  listTargets,
  createTarget,
  updateTarget,
  getTargetReport,
  getReceiverView,
  syncReceiver,
  settleDueTargets,
  creditReward,
  computeProgress,
};
