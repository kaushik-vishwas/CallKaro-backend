const crypto = require('crypto');
const {config} = require('../config');
const RechargeOffer = require('../models/RechargeOffer');
const RechargeOfferSettings = require('../models/RechargeOfferSettings');
const RechargeOfferAttempt = require('../models/RechargeOfferAttempt');
const Order = require('../models/Order');
const Caller = require('../models/Caller');

/**
 * Progressive recharge offers.
 *
 * A caller's day starts with offer 1 (once per IST day). Each successful,
 * verified payment completes the current offer and schedules the next one to
 * unlock `waitMinutes` later. An unlocked offer is redeemable for
 * `validityMinutes` from its activation time.
 *
 * All timing is evaluated on the server from timestamps (see
 * `syncCallerOffers`), so nothing depends on a scheduler or on the app being
 * open. Lazy evaluation on each read/write moves attempts through:
 *   waiting → active (at unlockAt) → expired (at expiresAt)
 *   active  → completed (verified payment)
 */

const MIN_MS = 60 * 1000;
const IST = 'Asia/Kolkata';

const DEFAULT_SETTINGS = {
  enabled: true,
  waitMinutes: 30,
  validityMinutes: 120,
  firstOfferOncePerDay: true,
};

const DEFAULT_OFFERS = [
  {position: 1, amountInr: 159, coins: 5000},
  {position: 2, amountInr: 200, coins: 12000},
  {position: 3, amountInr: 400, coins: 25000},
];

function httpError(message, status) {
  return Object.assign(new Error(message), {statusCode: status, status});
}

/** YYYY-MM-DD for the given instant in India Standard Time. */
function istDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: IST,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

// ---------------------------------------------------------------------------
// Settings and sequence
// ---------------------------------------------------------------------------

async function getSettings() {
  let doc = await RechargeOfferSettings.findOne({key: 'default'}).lean();
  if (!doc) {
    try {
      doc = (await RechargeOfferSettings.create({key: 'default', ...DEFAULT_SETTINGS})).toObject();
    } catch (err) {
      if (err?.code !== 11000) throw err;
      doc = await RechargeOfferSettings.findOne({key: 'default'}).lean();
    }
  }
  return doc;
}

/** Seeds the default sequence and settings on first run only. */
async function seedDefaults() {
  await getSettings();
  const count = await RechargeOffer.estimatedDocumentCount();
  if (count > 0) return 0;
  await RechargeOffer.insertMany(
    DEFAULT_OFFERS.map(offer => ({id: crypto.randomUUID(), ...offer, status: 'active'})),
  );
  return DEFAULT_OFFERS.length;
}

async function firstActiveOffer(afterPosition = 0) {
  return RechargeOffer.findOne({status: 'active', position: {$gt: afterPosition}})
    .sort({position: 1})
    .lean();
}

function toSettingsItem(settings) {
  return {
    enabled: settings.enabled,
    waitMinutes: settings.waitMinutes,
    validityMinutes: settings.validityMinutes,
    firstOfferOncePerDay: settings.firstOfferOncePerDay,
  };
}

function toOfferItem(offer) {
  return {
    id: offer.id,
    position: offer.position,
    amountInr: offer.amountInr,
    coins: offer.coins,
    status: offer.status,
    createdAt: offer.createdAt,
    updatedAt: offer.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Caller state machine
// ---------------------------------------------------------------------------

async function latestAttempt(callerId) {
  return RechargeOfferAttempt.findOne({callerId})
    .sort({createdAt: -1, position: -1})
    .lean();
}

/**
 * Moves a caller's offers forward to match `now`: unlocks a waiting offer
 * when its time has come, expires an active offer past its validity, and
 * starts a new cycle when the caller is eligible. Safe to call repeatedly.
 */
async function syncCallerOffers(callerId, now = new Date()) {
  const settings = await getSettings();
  if (!settings.enabled) {
    return {settings, latest: null};
  }

  const waitMs = settings.waitMinutes * MIN_MS;
  const validityMs = settings.validityMinutes * MIN_MS;
  const todayKey = istDateKey(now);
  let latest = await latestAttempt(callerId);

  // 1. Unlock a waiting offer once its wait has elapsed.
  if (latest?.status === 'waiting' && now >= new Date(latest.unlockAt)) {
    await activateWaiting(latest, settings, now);
    latest = await latestAttempt(callerId);
  }

  // 2. Expire an active offer once its validity has passed.
  if (latest?.status === 'active' && now >= new Date(latest.expiresAt)) {
    await RechargeOfferAttempt.updateOne(
      {id: latest.id, status: 'active'},
      {$set: {status: 'expired', expiredAt: latest.expiresAt}},
    );
    latest = await latestAttempt(callerId);
  }

  // 3. Start a new cycle when nothing is running and the caller is eligible.
  if (!latest || latest.status === 'completed' || latest.status === 'expired') {
    const lastEventAt = latest
      ? new Date(latest.completedAt || latest.expiredAt || latest.createdAt)
      : null;
    const eligible = !latest
      || (settings.firstOfferOncePerDay
        ? latest.dayKey !== todayKey
        : now.getTime() - lastEventAt.getTime() >= waitMs);

    if (eligible) {
      const first = await firstActiveOffer(0);
      if (first) {
        // Once-per-day cycles get a deterministic id, so concurrent requests
        // collide on the unique index instead of creating two cycles.
        const cycleId = settings.firstOfferOncePerDay
          ? `day:${todayKey}`
          : crypto.randomUUID();
        try {
          await RechargeOfferAttempt.create({
            id: crypto.randomUUID(),
            callerId,
            cycleId,
            dayKey: todayKey,
            offerId: first.id,
            position: first.position,
            amountInr: first.amountInr,
            coins: first.coins,
            status: 'active',
            activatedAt: now,
            expiresAt: new Date(now.getTime() + validityMs),
          });
        } catch (err) {
          if (err?.code !== 11000) throw err;
        }
        latest = await latestAttempt(callerId);
      }
    }
  }

  return {settings, latest};
}

/** Turns a due waiting attempt into an active one (or expires it if its offer was removed). */
async function activateWaiting(attempt, settings, now) {
  const activatedAt = new Date(attempt.unlockAt);
  const expiresAt = new Date(activatedAt.getTime() + settings.validityMinutes * MIN_MS);

  // Offer still configured: refresh amount and coins to the admin's current values.
  const stillActive = attempt.offerId
    ? await RechargeOffer.findOne({id: attempt.offerId, status: 'active'}).lean()
    : null;
  if (stillActive) {
    await RechargeOfferAttempt.updateOne(
      {id: attempt.id, status: 'waiting'},
      {
        $set: {
          status: 'active',
          amountInr: stillActive.amountInr,
          coins: stillActive.coins,
          activatedAt,
          expiresAt,
        },
      },
    );
    return;
  }

  // Offer was removed or deactivated while waiting: move to the next one.
  const next = await firstActiveOffer(attempt.position);
  if (!next) {
    await RechargeOfferAttempt.updateOne(
      {id: attempt.id, status: 'waiting'},
      {$set: {status: 'expired', expiredAt: activatedAt}},
    );
    return;
  }
  await RechargeOfferAttempt.updateOne(
    {id: attempt.id, status: 'waiting'},
    {
      $set: {
        status: 'active',
        offerId: next.id,
        position: next.position,
        amountInr: next.amountInr,
        coins: next.coins,
        activatedAt,
        expiresAt,
      },
    },
  );
}

function toCallerAttempt(attempt) {
  return {
    attemptId: attempt.id,
    position: attempt.position,
    amountInr: attempt.amountInr,
    coins: attempt.coins,
    status: attempt.status,
    unlockAt: iso(attempt.unlockAt),
    activatedAt: iso(attempt.activatedAt),
    expiresAt: iso(attempt.expiresAt),
    completedAt: iso(attempt.completedAt),
    expiredAt: iso(attempt.expiredAt),
  };
}

/**
 * What the caller app shows. `status` is the latest attempt's status:
 * 'active' (redeemable, countdown to expiresAt), 'waiting' (next offer
 * unlocks at unlockAt), 'completed' or 'expired' (nothing more today),
 * or 'none' (feature off or no offer available).
 */
async function getCallerOfferState(callerId, now = new Date()) {
  const {settings, latest} = await syncCallerOffers(callerId, now);
  const base = {
    enabled: settings.enabled,
    serverTime: now.toISOString(),
    waitMinutes: settings.waitMinutes,
    validityMinutes: settings.validityMinutes,
  };
  if (!latest) {
    return {...base, status: 'none', current: null, steps: []};
  }
  const steps = await RechargeOfferAttempt.find({callerId, cycleId: latest.cycleId})
    .sort({position: 1})
    .lean();
  return {
    ...base,
    status: latest.status,
    current: toCallerAttempt(latest),
    steps: steps.map(toCallerAttempt),
  };
}

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------

function orderPayload(order, razorpayKeyId) {
  return {
    orderId: order.id,
    amount: order.amount,
    amountPaise: order.amountPaise,
    currency: order.currency || 'INR',
    coins: order.coins,
    purpose: 'recharge_offer',
    offerAttemptId: order.offerAttemptId,
    razorpayKeyId,
  };
}

/**
 * Creates (or reuses) the Razorpay order for the caller's currently active
 * offer. Reusing the open order means one attempt can never be paid through
 * two separate orders.
 */
async function createOfferOrder(callerId, attemptId, now = new Date()) {
  const {settings, latest} = await syncCallerOffers(callerId, now);
  if (!settings.enabled) {
    return {ok: false, message: 'Recharge offers are not available right now.'};
  }
  if (!latest || latest.id !== attemptId) {
    return {ok: false, message: 'This offer is not available. Please refresh and try again.'};
  }
  if (latest.status === 'expired') {
    return {ok: false, message: 'This offer has expired.'};
  }
  if (latest.status !== 'active') {
    return {ok: false, message: 'This offer is not unlocked yet.'};
  }

  const open = await Order.findOne({
    userId: callerId,
    purpose: 'recharge_offer',
    offerAttemptId: attemptId,
    status: 'created',
  })
    .sort({createdAt: -1})
    .lean();
  if (open) {
    return {
      ok: true,
      data: {
        ...orderPayload(open, config.razorpayKeyId),
        expiresAt: iso(latest.expiresAt),
        position: latest.position,
      },
    };
  }

  const {createRazorpayOrder} = require('./razorpay.service');
  const amountPaise = latest.amountInr * 100;
  let rzpOrder;
  try {
    rzpOrder = await createRazorpayOrder({
      amountPaise,
      currency: 'INR',
      receipt: `rco_${String(callerId).slice(-6)}_${Date.now()}`.slice(0, 40),
      notes: {
        userId: String(callerId),
        purpose: 'recharge_offer',
        coins: String(latest.coins),
        offerAttemptId: attemptId,
      },
    });
  } catch (error) {
    return {ok: false, message: error.message || 'Failed to create Razorpay order.'};
  }

  const order = await Order.create({
    id: rzpOrder.id,
    userId: callerId,
    purpose: 'recharge_offer',
    planId: null,
    offerAttemptId: attemptId,
    amount: latest.amountInr,
    amountPaise,
    coins: latest.coins,
    currency: 'INR',
    status: 'created',
  });

  return {
    ok: true,
    data: {
      ...orderPayload(order, config.razorpayKeyId),
      expiresAt: iso(latest.expiresAt),
      position: latest.position,
    },
  };
}

/** Schedules the offer after `attempt`, unlocking waitMinutes from now. */
async function scheduleNext(attempt, settings, now) {
  const next = await firstActiveOffer(attempt.position);
  if (!next) return null;
  const unlockAt = new Date(now.getTime() + settings.waitMinutes * MIN_MS);
  try {
    await RechargeOfferAttempt.create({
      id: crypto.randomUUID(),
      callerId: attempt.callerId,
      cycleId: attempt.cycleId,
      dayKey: attempt.dayKey,
      offerId: next.id,
      position: next.position,
      amountInr: next.amountInr,
      coins: next.coins,
      status: 'waiting',
      unlockAt,
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
  return {position: next.position, amountInr: next.amountInr, coins: next.coins, unlockAt: iso(unlockAt)};
}

/**
 * Completes an offer order after the shared signature check has passed.
 * The paid transition is an atomic claim, so a duplicate verify call can
 * never credit the coins twice.
 */
async function verifyOfferPayment(callerId, order, payload, verifySignature, now = new Date()) {
  const {razorpayPaymentId, razorpaySignature} = payload;

  if (!verifySignature(order.id, razorpayPaymentId, razorpaySignature)) {
    require('./failureEvent.service').recordServerFailure('payment', 'gateway', {
      refId: order.id,
      userId: callerId,
      stage: 'signature_mismatch',
      message: 'Invalid payment signature.',
    });
    return {ok: false, message: 'Invalid payment signature.'};
  }

  const claimed = await Order.findOneAndUpdate(
    {id: order.id, userId: callerId, status: {$ne: 'paid'}},
    {
      $set: {
        status: 'paid',
        razorpayPaymentId,
        razorpaySignature,
        paidAt: now,
      },
    },
  );

  if (!claimed) {
    const caller = await Caller.findOne({id: callerId}).lean();
    return {
      ok: true,
      data: {
        orderId: order.id,
        paymentId: razorpayPaymentId,
        purpose: 'recharge_offer',
        coinsAdded: 0,
        coins: Number(caller?.coins || 0) + Number(caller?.promoCoins || 0),
        message: 'Payment already verified.',
      },
    };
  }

  const coins = Number(order.coins || 0);
  const caller = await Caller.findOneAndUpdate(
    {id: callerId},
    {$inc: {coins, lifetimeRechargedCoins: coins}},
    {returnDocument: 'after'},
  );
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  // Complete the attempt only while it is still active. A payment that lands
  // after the validity window is still credited (the caller paid while the
  // offer was valid) but does not unlock the next offer.
  const settings = await getSettings();
  const completed = await RechargeOfferAttempt.findOneAndUpdate(
    {id: order.offerAttemptId, callerId, status: 'active'},
    {
      $set: {
        status: 'completed',
        completedAt: now,
        orderId: order.id,
        paymentId: razorpayPaymentId,
        coinsGranted: coins,
      },
    },
    {returnDocument: 'after'},
  ).lean();

  let nextOffer = null;
  if (completed) {
    nextOffer = await scheduleNext(completed, settings, now);
  } else {
    await RechargeOfferAttempt.updateOne(
      {id: order.offerAttemptId, callerId},
      {$set: {orderId: order.id, paymentId: razorpayPaymentId, coinsGranted: coins}},
    );
    console.warn(
      `[rechargeOffer] payment ${razorpayPaymentId} credited after attempt ${order.offerAttemptId} left the active state`,
    );
  }

  try {
    await require('./rewardCampaign.service').onQualifyingRecharge({
      callerId,
      amountInr: Number(order.amount || 0),
      orderId: order.id,
    });
  } catch (err) {
    console.error('[campaign.enroll]', err.message || err);
  }

  const walletCoins = Number(caller.coins || 0) + Number(caller.promoCoins || 0);
  require('./notification.service')
    .createForCaller({
      callerId,
      type: 'recharge_success',
      title: 'Recharge successful',
      body: `${coins.toLocaleString('en-IN')} coins added to your wallet.`,
      data: {orderId: order.id, coinsAdded: coins, coins: walletCoins},
      pushKey: `order:${order.id}`,
    })
    .catch(() => undefined);

  return {
    ok: true,
    data: {
      orderId: order.id,
      paymentId: razorpayPaymentId,
      purpose: 'recharge_offer',
      coinsAdded: coins,
      baseCoinsAdded: coins,
      bonusCoinsAdded: 0,
      coins: walletCoins,
      offerCompleted: Boolean(completed),
      nextOffer,
      message: 'Payment verified successfully',
    },
  };
}

// ---------------------------------------------------------------------------
// Admin: settings and sequence
// ---------------------------------------------------------------------------

function parseIntInRange(value, label, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw httpError(`${label} must be a whole number between ${min} and ${max}.`, 400);
  }
  return num;
}

function parseBool(value, label) {
  if (typeof value !== 'boolean') {
    throw httpError(`${label} must be true or false.`, 400);
  }
  return value;
}

async function getAdminOverview() {
  const [settings, offers] = await Promise.all([
    getSettings(),
    RechargeOffer.find().sort({position: 1}).lean(),
  ]);
  return {settings: toSettingsItem(settings), offers: offers.map(toOfferItem)};
}

async function updateSettings(payload = {}) {
  const update = {};
  if (payload.enabled !== undefined) update.enabled = parseBool(payload.enabled, 'Enabled');
  if (payload.firstOfferOncePerDay !== undefined) {
    update.firstOfferOncePerDay = parseBool(payload.firstOfferOncePerDay, 'Once-per-day');
  }
  if (payload.waitMinutes !== undefined) {
    update.waitMinutes = parseIntInRange(payload.waitMinutes, 'Waiting time', 0, 1440);
  }
  if (payload.validityMinutes !== undefined) {
    update.validityMinutes = parseIntInRange(payload.validityMinutes, 'Validity', 1, 1440);
  }
  const settings = await RechargeOfferSettings.findOneAndUpdate(
    {key: 'default'},
    {$set: update},
    {returnDocument: 'after', upsert: true, setDefaultsOnInsert: true},
  ).lean();
  return toSettingsItem(settings);
}

async function assertPositionFree(position, exceptId = null) {
  const clash = await RechargeOffer.findOne({
    position,
    ...(exceptId ? {id: {$ne: exceptId}} : {}),
  }).lean();
  if (clash) {
    throw httpError(`Another offer already uses position ${position}.`, 409);
  }
}

async function createOffer({amountInr, coins, position, status = 'active'}) {
  let pos;
  if (position === undefined || position === null || position === '') {
    const last = await RechargeOffer.findOne().sort({position: -1}).lean();
    pos = (last?.position || 0) + 1;
  } else {
    pos = parseIntInRange(position, 'Position', 1, 999);
  }
  await assertPositionFree(pos);
  const offer = await RechargeOffer.create({
    id: crypto.randomUUID(),
    position: pos,
    amountInr: parseIntInRange(amountInr, 'Amount', 1, 1000000),
    coins: parseIntInRange(coins, 'Coins', 1, 100000000),
    status: status === 'inactive' ? 'inactive' : 'active',
  });
  return toOfferItem(offer);
}

async function updateOffer(id, {amountInr, coins, position, status}) {
  const offer = await RechargeOffer.findOne({id});
  if (!offer) return null;
  if (position !== undefined) {
    const pos = parseIntInRange(position, 'Position', 1, 999);
    await assertPositionFree(pos, id);
    offer.position = pos;
  }
  if (amountInr !== undefined) offer.amountInr = parseIntInRange(amountInr, 'Amount', 1, 1000000);
  if (coins !== undefined) offer.coins = parseIntInRange(coins, 'Coins', 1, 100000000);
  if (status !== undefined) offer.status = status === 'inactive' ? 'inactive' : 'active';
  await offer.save();
  return toOfferItem(offer);
}

async function deleteOffer(id) {
  const result = await RechargeOffer.deleteOne({id});
  return result.deletedCount > 0;
}

// ---------------------------------------------------------------------------
// Admin: tracking
// ---------------------------------------------------------------------------

async function getStats() {
  const [rows, unlocked] = await Promise.all([
    RechargeOfferAttempt.aggregate([
      {
        $group: {
          _id: '$status',
          count: {$sum: 1},
          coins: {$sum: '$coinsGranted'},
          revenueInr: {$sum: {$cond: [{$eq: ['$status', 'completed']}, '$amountInr', 0]}},
        },
      },
    ]),
    RechargeOfferAttempt.countDocuments({activatedAt: {$ne: null}}),
  ]);
  const byStatus = Object.fromEntries(rows.map(row => [row._id, row]));
  return {
    successfulRecharges: byStatus.completed?.count || 0,
    expiredOffers: byStatus.expired?.count || 0,
    activeOffers: byStatus.active?.count || 0,
    waitingOffers: byStatus.waiting?.count || 0,
    unlockedOffers: unlocked,
    coinsGranted: rows.reduce((sum, row) => sum + (row.coins || 0), 0),
    revenueInr: byStatus.completed?.revenueInr || 0,
  };
}

/** Caller-wise status: one row per caller with their latest offer and totals. */
async function listCallers({status, page = 1, limit = 25} = {}) {
  const pageNum = Math.max(1, Number(page) || 1);
  const perPage = Math.min(100, Math.max(1, Number(limit) || 25));

  const match = status ? [{$match: {'latest.status': status}}] : [];
  const [result] = await RechargeOfferAttempt.aggregate([
    {$sort: {createdAt: -1, position: -1}},
    {
      $group: {
        _id: '$callerId',
        latest: {$first: '$$ROOT'},
        attempts: {$sum: 1},
        completed: {$sum: {$cond: [{$eq: ['$status', 'completed']}, 1, 0]}},
        expired: {$sum: {$cond: [{$eq: ['$status', 'expired']}, 1, 0]}},
        unlocked: {$sum: {$cond: [{$ne: ['$activatedAt', null]}, 1, 0]}},
        revenueInr: {$sum: {$cond: [{$eq: ['$status', 'completed']}, '$amountInr', 0]}},
        coinsGranted: {$sum: '$coinsGranted'},
      },
    },
    {$sort: {'latest.createdAt': -1}},
    ...match,
    {
      $facet: {
        items: [{$skip: (pageNum - 1) * perPage}, {$limit: perPage}],
        total: [{$count: 'count'}],
      },
    },
  ]);

  const rows = result?.items || [];
  const callers = await Caller.find({id: {$in: rows.map(row => row._id)}})
    .select('id name phone email')
    .lean();
  const byId = new Map(callers.map(c => [c.id, c]));

  return {
    total: result?.total?.[0]?.count || 0,
    page: pageNum,
    limit: perPage,
    items: rows.map(row => {
      const caller = byId.get(row._id);
      return {
        callerId: row._id,
        name: caller?.name || '',
        phone: caller?.phone || '',
        email: caller?.email || '',
        latestStatus: row.latest.status,
        latestPosition: row.latest.position,
        latestAmountInr: row.latest.amountInr,
        latestCoins: row.latest.coins,
        unlockAt: iso(row.latest.unlockAt),
        expiresAt: iso(row.latest.expiresAt),
        attempts: row.attempts,
        unlocked: row.unlocked,
        completed: row.completed,
        expired: row.expired,
        revenueInr: row.revenueInr,
        coinsGranted: row.coinsGranted,
        lastActivityAt: iso(row.latest.updatedAt || row.latest.createdAt),
      };
    }),
  };
}

async function getCallerHistory(callerId) {
  const [caller, attempts] = await Promise.all([
    Caller.findOne({id: callerId}).select('id name phone email').lean(),
    RechargeOfferAttempt.find({callerId}).sort({createdAt: -1}).limit(200).lean(),
  ]);
  return {
    caller: caller ? {id: caller.id, name: caller.name, phone: caller.phone, email: caller.email} : null,
    attempts: attempts.map(a => ({
      attemptId: a.id,
      cycleId: a.cycleId,
      dayKey: a.dayKey,
      position: a.position,
      amountInr: a.amountInr,
      coins: a.coins,
      status: a.status,
      unlockAt: iso(a.unlockAt),
      activatedAt: iso(a.activatedAt),
      expiresAt: iso(a.expiresAt),
      completedAt: iso(a.completedAt),
      expiredAt: iso(a.expiredAt),
      orderId: a.orderId,
      paymentId: a.paymentId,
      coinsGranted: a.coinsGranted,
    })),
  };
}

module.exports = {
  seedDefaults,
  getCallerOfferState,
  createOfferOrder,
  verifyOfferPayment,
  getAdminOverview,
  updateSettings,
  createOffer,
  updateOffer,
  deleteOffer,
  getStats,
  listCallers,
  getCallerHistory,
};
