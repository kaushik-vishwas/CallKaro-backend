const crypto = require('crypto');
const RewardCampaign = require('../models/RewardCampaign');
const CampaignEnrollment = require('../models/CampaignEnrollment');
const CampaignClaim = require('../models/CampaignClaim');
const Caller = require('../models/Caller');

const IST = 'Asia/Kolkata';
const DAY_MS = 86400000;

function httpError(message, status) {
  return Object.assign(new Error(message), {statusCode: status, status});
}

// ---------------------------------------------------------------------------
// Dates (IST calendar days)
// ---------------------------------------------------------------------------

/** YYYY-MM-DD for the given instant in India Standard Time. */
function istDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: IST,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Whole calendar days from one YYYY-MM-DD key to another. */
function dayDiff(fromKey, toKey) {
  return Math.round((Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) / DAY_MS);
}

function dailyCoinsFor(campaign, dayNumber) {
  const list = campaign.dailyCoins || [];
  if (!list.length) return 0;
  return Math.max(0, Number(list[(dayNumber - 1) % list.length]) || 0);
}

function inWindow(campaign, now = new Date()) {
  if (campaign.startsAt && now < new Date(campaign.startsAt)) return false;
  if (campaign.endsAt && now > new Date(campaign.endsAt)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

/**
 * Work out where a caller stands in a run.
 * Returns the day list, the claimable day (if any) and the derived status.
 */
function computeSchedule(campaign, enrollment, today = istDateKey()) {
  const total = enrollment.totalDays;
  const claimed = new Set(enrollment.claimedDays || []);
  const claimedToday = enrollment.lastClaimDate === today;
  const elapsed = Math.max(0, dayDiff(enrollment.startDate, today));
  const todayDay = elapsed + 1; // calendar day number within the run
  const policy = campaign.missedDayPolicy || 'forfeit';

  let currentDay;
  let claimableDay = null;
  let status = enrollment.status;

  if (policy === 'forfeit') {
    currentDay = Math.min(todayDay, total);
    if (claimed.size >= total) {
      status = 'completed';
    } else if (todayDay > total) {
      status = 'expired';
    }
    if (status === 'active' && todayDay <= total && !claimed.has(todayDay) && !claimedToday) {
      claimableDay = todayDay;
    }
  } else {
    // pause: the next unclaimed day is always the next one in order
    currentDay = Math.min(claimed.size + 1, total);
    if (claimed.size >= total) {
      status = 'completed';
    } else if (!claimedToday) {
      claimableDay = claimed.size + 1;
    }
  }

  const days = [];
  for (let d = 1; d <= total; d += 1) {
    let state;
    if (claimed.has(d)) {
      state = 'claimed';
    } else if (policy === 'forfeit') {
      if (d < todayDay) state = 'missed';
      else if (d === todayDay && d <= total) state = d === claimableDay ? 'claimable' : 'pending';
      else state = 'upcoming';
    } else if (d === claimableDay) {
      state = 'claimable';
    } else if (d === claimed.size + 1) {
      state = 'pending';
    } else {
      state = 'upcoming';
    }
    days.push({day: d, coins: dailyCoinsFor(campaign, d), state});
  }

  return {
    status,
    currentDay,
    totalDays: total,
    claimableDay,
    claimableCoins: claimableDay ? dailyCoinsFor(campaign, claimableDay) : 0,
    canClaimToday: claimableDay !== null,
    days,
  };
}

/** Persist a derived status change (completed / expired) so reports stay accurate. */
async function syncStatus(enrollment, status) {
  if (status !== enrollment.status) {
    await CampaignEnrollment.updateOne({id: enrollment.id}, {$set: {status}});
    enrollment.status = status;
  }
}

// ---------------------------------------------------------------------------
// Enrollment on a qualifying recharge
// ---------------------------------------------------------------------------

function startFreshRun(enrollment, campaign, today) {
  enrollment.startDate = today;
  enrollment.totalDays = campaign.durationDays;
  enrollment.claimedDays = [];
  enrollment.lastClaimDate = null;
  enrollment.status = 'active';
}

/**
 * Called after a recharge is verified. Enrolls the caller in every active,
 * in-window campaign whose minimum the recharge meets. Idempotent per order.
 */
async function onQualifyingRecharge({callerId, amountInr, orderId}) {
  const amount = Math.max(0, Number(amountInr) || 0);
  if (!callerId || amount <= 0) return {enrolled: []};

  const today = istDateKey();
  const campaigns = await RewardCampaign.find({
    status: 'active',
    minRechargeInr: {$lte: amount},
  }).lean();
  const now = new Date();
  const enrolled = [];

  for (const campaign of campaigns) {
    if (!inWindow(campaign, now)) continue;

    let enrollment = await CampaignEnrollment.findOne({
      campaignId: campaign.id,
      callerId,
    });

    if (!enrollment) {
      enrollment = new CampaignEnrollment({
        id: crypto.randomUUID(),
        campaignId: campaign.id,
        callerId,
        startDate: today,
        totalDays: campaign.durationDays,
        claimedDays: [],
        status: 'active',
      });
    } else if (enrollment.rechargeOrderIds.includes(orderId)) {
      continue; // this payment was already counted
    } else if (enrollment.status === 'active') {
      const policy = campaign.extensionPolicy || 'extend';
      if (policy === 'extend') {
        enrollment.totalDays += campaign.durationDays;
      } else if (policy === 'restart') {
        startFreshRun(enrollment, campaign, today);
      }
      // 'none': progress unchanged
    } else {
      // completed or expired: a new recharge starts a new run
      startFreshRun(enrollment, campaign, today);
    }

    enrollment.rechargeAmountInr = (enrollment.rechargeAmountInr || 0) + amount;
    enrollment.rechargeCount = (enrollment.rechargeCount || 0) + 1;
    if (orderId) enrollment.rechargeOrderIds.push(orderId);
    await enrollment.save();
    enrolled.push({campaignId: campaign.id, enrollmentId: enrollment.id});
  }

  return {enrolled};
}

// ---------------------------------------------------------------------------
// Caller side
// ---------------------------------------------------------------------------

async function getCallerCampaigns(callerId) {
  const today = istDateKey();
  const [campaigns, enrollments, caller] = await Promise.all([
    RewardCampaign.find({status: 'active'}).sort({minRechargeInr: 1}).lean(),
    CampaignEnrollment.find({callerId}).lean(),
    Caller.findOne({id: callerId}).select('promoCoins').lean(),
  ]);
  const byCampaign = new Map(enrollments.map(e => [e.campaignId, e]));
  const now = new Date();

  const items = [];
  for (const campaign of campaigns) {
    if (!inWindow(campaign, now)) continue;
    const enrollmentRow = byCampaign.get(campaign.id);
    let enrollment = null;
    if (enrollmentRow) {
      const schedule = computeSchedule(campaign, enrollmentRow, today);
      await syncStatus(enrollmentRow, schedule.status);
      enrollment = {
        status: schedule.status,
        startDate: enrollmentRow.startDate,
        currentDay: schedule.currentDay,
        totalDays: schedule.totalDays,
        claimedDays: enrollmentRow.claimedDays,
        claimableDay: schedule.claimableDay,
        claimableCoins: schedule.claimableCoins,
        canClaimToday: schedule.canClaimToday,
        totalCoinsClaimed: enrollmentRow.totalCoinsClaimed || 0,
        rechargeAmountInr: enrollmentRow.rechargeAmountInr || 0,
        days: schedule.days,
      };
    }
    items.push({
      id: campaign.id,
      name: campaign.name,
      minRechargeInr: campaign.minRechargeInr,
      durationDays: campaign.durationDays,
      totalCoins: (campaign.dailyCoins || []).reduce((s, c) => s + (Number(c) || 0), 0),
      dailyCoins: campaign.dailyCoins,
      missedDayPolicy: campaign.missedDayPolicy,
      extensionPolicy: campaign.extensionPolicy,
      endsAt: campaign.endsAt || null,
      enrollment,
    });
  }

  return {
    promoCoins: Number(caller?.promoCoins || 0),
    campaigns: items,
  };
}

/**
 * Claim today's reward for a campaign. Credits promoCoins and writes the ledger.
 * The conditional update guarantees one claim per day even under concurrent taps.
 */
async function claimCampaignDay(callerId, campaignId) {
  const campaign = await RewardCampaign.findOne({id: campaignId}).lean();
  if (!campaign || campaign.status !== 'active' || !inWindow(campaign)) {
    throw httpError('This reward campaign is not available.', 404);
  }
  const enrollment = await CampaignEnrollment.findOne({campaignId, callerId});
  if (!enrollment) {
    throw httpError('You are not enrolled in this campaign. Recharge to qualify.', 404);
  }

  const today = istDateKey();
  const schedule = computeSchedule(campaign, enrollment, today);
  await syncStatus(enrollment, schedule.status);
  if (schedule.status !== 'active') {
    throw httpError(
      schedule.status === 'completed'
        ? 'You have already claimed all rewards in this campaign.'
        : 'This campaign has ended. Recharge again to start a new run.',
      409,
    );
  }
  if (!schedule.claimableDay) {
    throw httpError('Today\'s reward is already claimed. Come back tomorrow.', 409);
  }

  const day = schedule.claimableDay;
  const coins = dailyCoinsFor(campaign, day);

  const result = await CampaignEnrollment.updateOne(
    {
      id: enrollment.id,
      claimedDays: {$ne: day},
      lastClaimDate: {$ne: today},
    },
    {
      $push: {claimedDays: day},
      $set: {lastClaimDate: today},
      $inc: {totalCoinsClaimed: coins},
    },
  );
  if (result.modifiedCount !== 1) {
    throw httpError('Today\'s reward is already claimed. Come back tomorrow.', 409);
  }

  await CampaignClaim.create({
    id: crypto.randomUUID(),
    enrollmentId: enrollment.id,
    campaignId,
    campaignName: campaign.name,
    callerId,
    day,
    coins,
    claimDate: today,
    runStartDate: enrollment.startDate,
  });

  const caller = await Caller.findOneAndUpdate(
    {id: callerId},
    {$inc: {promoCoins: coins}},
    {new: true, select: 'promoCoins'},
  ).lean();

  return {
    day,
    coins,
    promoCoins: Number(caller?.promoCoins || 0),
    status: schedule.status === 'active' && day === schedule.totalDays ? 'completed' : 'active',
  };
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

function sanitizeCampaignInput(body = {}, {partial = false} = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) throw httpError('Campaign name is required.', 400);
    out.name = name.slice(0, 80);
  }
  if (!partial || body.minRechargeInr !== undefined) {
    const v = Number(body.minRechargeInr);
    if (!Number.isInteger(v) || v < 1) {
      throw httpError('Minimum recharge must be a whole rupee amount of at least ₹1.', 400);
    }
    out.minRechargeInr = v;
  }
  if (!partial || body.dailyCoins !== undefined || body.durationDays !== undefined) {
    const coins = Array.isArray(body.dailyCoins) ? body.dailyCoins.map(Number) : null;
    if (!coins || !coins.length) {
      throw httpError('Add the daily reward coins (one per day).', 400);
    }
    if (coins.length > 31) throw httpError('A campaign can run for at most 31 days.', 400);
    if (coins.some(c => !Number.isInteger(c) || c < 0)) {
      throw httpError('Daily coins must be whole numbers, 0 or more.', 400);
    }
    if (body.durationDays !== undefined && Number(body.durationDays) !== coins.length) {
      throw httpError('Duration must equal the number of daily reward entries.', 400);
    }
    out.dailyCoins = coins;
    out.durationDays = coins.length;
  }
  if (body.status !== undefined) {
    out.status = body.status === 'inactive' ? 'inactive' : 'active';
  }
  if (body.startsAt !== undefined) out.startsAt = body.startsAt ? new Date(body.startsAt) : null;
  if (body.endsAt !== undefined) out.endsAt = body.endsAt ? new Date(body.endsAt) : null;
  if (out.startsAt && out.endsAt && out.endsAt < out.startsAt) {
    throw httpError('End date must be after the start date.', 400);
  }
  if (body.missedDayPolicy !== undefined) {
    out.missedDayPolicy = body.missedDayPolicy === 'pause' ? 'pause' : 'forfeit';
  }
  if (body.extensionPolicy !== undefined) {
    const p = String(body.extensionPolicy);
    if (!['extend', 'restart', 'none'].includes(p)) {
      throw httpError('Extension rule must be extend, restart or none.', 400);
    }
    out.extensionPolicy = p;
  }
  return out;
}

function toCampaignItem(c, stats = {}) {
  return {
    id: c.id,
    name: c.name,
    minRechargeInr: c.minRechargeInr,
    durationDays: c.durationDays,
    dailyCoins: c.dailyCoins,
    totalCoins: (c.dailyCoins || []).reduce((s, v) => s + (Number(v) || 0), 0),
    status: c.status,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    missedDayPolicy: c.missedDayPolicy,
    extensionPolicy: c.extensionPolicy,
    enrolledCallers: stats.enrolled || 0,
    completedCallers: stats.completed || 0,
    coinsDistributed: stats.coinsDistributed || 0,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

async function campaignStats(campaignIds) {
  const [enrolls, claims] = await Promise.all([
    CampaignEnrollment.aggregate([
      {$match: {campaignId: {$in: campaignIds}}},
      {
        $group: {
          _id: '$campaignId',
          enrolled: {$sum: 1},
          completed: {$sum: {$cond: [{$eq: ['$status', 'completed']}, 1, 0]}},
        },
      },
    ]),
    CampaignClaim.aggregate([
      {$match: {campaignId: {$in: campaignIds}}},
      {$group: {_id: '$campaignId', coins: {$sum: '$coins'}}},
    ]),
  ]);
  const map = new Map();
  for (const row of enrolls) map.set(row._id, {...(map.get(row._id) || {}), enrolled: row.enrolled, completed: row.completed});
  for (const row of claims) map.set(row._id, {...(map.get(row._id) || {}), coinsDistributed: row.coins});
  return map;
}

async function listCampaigns() {
  const campaigns = await RewardCampaign.find().sort({createdAt: -1}).lean();
  const stats = await campaignStats(campaigns.map(c => c.id));
  return campaigns.map(c => toCampaignItem(c, stats.get(c.id)));
}

async function createCampaign(body = {}) {
  const fields = sanitizeCampaignInput(body);
  if (fields.minRechargeInr === undefined || fields.dailyCoins === undefined) {
    throw httpError('Minimum recharge and daily coins are required.', 400);
  }
  const campaign = await RewardCampaign.create({
    id: crypto.randomUUID(),
    status: 'active',
    missedDayPolicy: 'forfeit',
    extensionPolicy: 'extend',
    ...fields,
  });
  // New active campaigns are announced to callers as a promotion push.
  require('./pushNotification.service')
    .broadcastPromotion({
      title: `New offer: ${campaign.name}`,
      body: `Recharge ₹${campaign.minRechargeInr}+ to join and earn ${campaign.dailyCoins} coins a day.`,
      pushKey: `campaign:${campaign.id}`,
      data: {campaignId: campaign.id},
    })
    .catch(err => console.error('[push.campaign.broadcast]', err.message || err));
  return toCampaignItem(campaign.toObject());
}

async function updateCampaign(id, body = {}) {
  const campaign = await RewardCampaign.findOne({id});
  if (!campaign) return null;
  const fields = sanitizeCampaignInput(body, {partial: true});
  const scheduleChange =
    fields.dailyCoins !== undefined || fields.durationDays !== undefined;
  if (scheduleChange && (await CampaignEnrollment.exists({campaignId: id}))) {
    throw httpError(
      'This campaign already has callers. Create a new campaign to change the schedule.',
      409,
    );
  }
  Object.assign(campaign, fields);
  await campaign.save();
  const stats = await campaignStats([id]);
  return toCampaignItem(campaign.toObject(), stats.get(id));
}

/** Enrollments with the caller's name, for the admin report. */
async function campaignReport(campaignId, {page = 1, limit = 50} = {}) {
  const campaign = await RewardCampaign.findOne({id: campaignId}).lean();
  if (!campaign) return null;
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(limit) || 50));
  const today = istDateKey();

  const [rows, total] = await Promise.all([
    CampaignEnrollment.find({campaignId})
      .sort({updatedAt: -1})
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    CampaignEnrollment.countDocuments({campaignId}),
  ]);
  const callers = await Caller.find({id: {$in: rows.map(r => r.callerId)}})
    .select('id name')
    .lean();
  const names = new Map(callers.map(c => [c.id, c.name || 'Caller']));

  return {
    campaign: toCampaignItem(campaign),
    items: rows.map(row => {
      const schedule = computeSchedule(campaign, row, today);
      return {
        callerId: row.callerId,
        callerName: names.get(row.callerId) || 'Caller',
        rechargeAmountInr: row.rechargeAmountInr || 0,
        rechargeCount: row.rechargeCount || 0,
        daysClaimed: (row.claimedDays || []).length,
        totalDays: row.totalDays,
        totalCoins: row.totalCoinsClaimed || 0,
        status: schedule.status,
        startDate: row.startDate,
      };
    }),
    page: pageNum,
    limit: pageSize,
    total,
  };
}

/** One caller's claim history in one campaign. */
async function callerCampaignHistory(campaignId, callerId) {
  const [campaign, enrollment, claims, caller] = await Promise.all([
    RewardCampaign.findOne({id: campaignId}).lean(),
    CampaignEnrollment.findOne({campaignId, callerId}).lean(),
    CampaignClaim.find({campaignId, callerId}).sort({day: 1, createdAt: 1}).lean(),
    Caller.findOne({id: callerId}).select('name').lean(),
  ]);
  if (!campaign) return null;
  const schedule = enrollment ? computeSchedule(campaign, enrollment, istDateKey()) : null;
  return {
    callerId,
    callerName: caller?.name || 'Caller',
    campaign: {id: campaign.id, name: campaign.name},
    status: schedule?.status || null,
    startDate: enrollment?.startDate || null,
    rechargeAmountInr: enrollment?.rechargeAmountInr || 0,
    totalCoins: enrollment?.totalCoinsClaimed || 0,
    claims: claims.map(c => ({
      day: c.day,
      coins: c.coins,
      claimDate: c.claimDate,
      runStartDate: c.runStartDate,
      createdAt: c.createdAt,
    })),
  };
}

async function promoSummary() {
  const [row] = await CampaignClaim.aggregate([
    {$group: {_id: null, coins: {$sum: '$coins'}, claims: {$sum: 1}}},
  ]);
  return {promoCoinsDistributed: row?.coins || 0, claimsMade: row?.claims || 0};
}

/** Ledger entries for the wallet history screen. */
async function listClaimsForWallet(callerId, limit = 40) {
  const rows = await CampaignClaim.find({callerId})
    .sort({createdAt: -1})
    .limit(limit)
    .lean();
  return rows.map(c => ({
    id: `promo:${c.id}`,
    type: 'promo_reward',
    title: `${c.campaignName || 'Recharge bonus'} · Day ${c.day}`,
    subtitle: 'Promotional coins',
    coinsDelta: c.coins,
    amountInr: null,
    direction: 'credit',
    createdAt: c.createdAt,
  }));
}

module.exports = {
  IST,
  istDateKey,
  dayDiff,
  computeSchedule,
  onQualifyingRecharge,
  getCallerCampaigns,
  claimCampaignDay,
  listCampaigns,
  createCampaign,
  updateCampaign,
  campaignReport,
  callerCampaignHistory,
  promoSummary,
  listClaimsForWallet,
};
