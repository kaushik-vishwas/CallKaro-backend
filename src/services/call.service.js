const Call = require('../models/Call');
const Caller = require('../models/Caller');
const FIRST_GIFT_RECHARGE_MESSAGE = 'Recharge to send your first gift.';
const Receiver = require('../models/Receiver');
const {config} = require('../config');
const {getIo} = require('../realtime/io');
const GiftTransaction = require('../models/GiftTransaction');
const giftService = require('./gift.service');
const {GIFT_CATEGORIES} = require('../models/Gift');
const callBilling = require('./callBilling');

const RING_TIMEOUT_MS = 45_000;
/** How long one settlement may hold a call's billing lock before others can take it. */
const BILLING_LOCK_MS = 8_000;
/** Checks connected calls whose clients have gone silent (no heartbeat). */
const PRESENCE_SWEEP_MS = 2_000;
/** Caller wallet fields that billing changes; persisted as atomic increments. */
const WALLET_FIELDS = ['coins', 'promoCoins', 'rewardCoins', 'welcomeTalkMinutes'];
/** Connected calls with no heartbeat for this long are treated as abandoned. */
const STALE_CONNECTED_MS = 90_000;
const ACTIVE_STATUSES = ['ringing', 'accepted', 'connected'];

/** Every connected call ends here, on the server, for caller and receiver at once. */
const CALL_TIME_LIMIT_SECONDS = 300;
/** While a caller can still pay for the next minute, re-check this often. */
const LIMIT_RECHECK_MS = 60 * 1000;
const limitTimers = new Map();
// Lowest admin-set category rate (used only if a call has no rate of its own).
const BASE_COIN_RATE = () => Number(getCallRatesByLevel()[3]) || 1;

const {getCallRatesByLevel} = require('./callRates.service');
const {
  applyVipCoinDiscount,
  getVipCoinDiscountPercent,
} = require('./vipPlans.service');

const ringTimers = new Map();

function isVipActive(caller) {
  return Boolean(
    caller?.vipExpiresAt && new Date(caller.vipExpiresAt).getTime() > Date.now(),
  );
}

function coinRateForReceiverLevel(level) {
  // Admin-managed rates (Call Rates tab), cached in callRates.service.
  const rates = getCallRatesByLevel();
  const n = Number(level) || 3;
  if (n <= 1) return rates[1];
  if (n === 2) return rates[2];
  return rates[3];
}

function resolveCoinRate(caller, receiverLevel) {
  const base = coinRateForReceiverLevel(receiverLevel);
  // VIP callers get the reduction set on their plan (Subscriptions tab).
  return isVipActive(caller)
    ? applyVipCoinDiscount(base, caller.vipPlan)
    : base;
}

function receiverSharePerMinute(receiverLevel) {
  const charge = coinRateForReceiverLevel(receiverLevel);
  return Math.max(1, Math.round(charge / 2));
}

/**
 * Coins the receiver finally keeps per minute (after the admin call split and
 * coin value). This is what the receiver app shows.
 */
function receiverFinalCoinsPerMinute(receiverLevel) {
  const {coinsToInr, inrToCoins} = require('./coinValue.service');
  const {getCallSplit} = require('./callSplit.service');
  const share = receiverSharePerMinute(receiverLevel);
  const pct = getCallSplit().receiverPercent;
  const inr = Math.round(coinsToInr(share) * pct) / 100;
  return inrToCoins(inr);
}

function remainingMinutesForCaller(caller, coinRate) {
  const rate = Math.max(1, Number(coinRate) || BASE_COIN_RATE());
  const welcome = Number(caller?.welcomeTalkMinutes || 0);
  const coins = availableCoinsForCaller(caller);
  return welcome + Math.floor(coins / rate);
}

/** Spendable coins across promo (campaign), daily reward and purchased balances. */
function availableCoinsForCaller(caller) {
  return (
    Number(caller?.promoCoins || 0) +
    Number(caller?.rewardCoins || 0) +
    Number(caller?.coins || 0)
  );
}

function mapGifts(list) {
  return (Array.isArray(list) ? list : []).map(item => ({
    id: item.id,
    giftId: item.giftId,
    name: item.name,
    emoji: item.emoji || '🎁',
    category: item.category || 'Flowers',
    coins: Number(item.coins || 0),
    quantity: Math.max(1, Number(item.quantity) || 1),
    unitCoins: Number(item.unitCoins || 0),
    sentAt: item.sentAt,
  }));
}

function publicCall(doc, {includeProvider = true, caller = null} = {}) {
  const row = doc.toObject ? doc.toObject() : doc;
  const rate = Number(row.coinRatePerMinute || BASE_COIN_RATE());
  const vip =
    Boolean(row.callerSnapshot?.isVip) ||
    (caller ? isVipActive(caller) : false);
  // Undo the plan discount to show the struck-through regular rate.
  const pct = vip ? getVipCoinDiscountPercent(caller?.vipPlan) : 0;
  const baseRate = vip
    ? Math.max(1, Math.round(rate / (1 - pct / 100)))
    : rate;
  const billed = Number(row.billedMinutes || 0);
  const gifts = mapGifts(row.gifts);
  const giftsCoinsCharged = Number(
    row.giftsCoinsCharged != null
      ? row.giftsCoinsCharged
      : gifts.reduce((sum, g) => sum + Number(g.coins || 0), 0),
  );
  const payload = {
    id: row.id,
    callerId: row.callerId,
    receiverId: row.receiverId,
    status: row.status,
    provider: row.provider || 'mock',
    coinRatePerMinute: rate,
    receiverCoinsPerMinute: Number(row.receiverCoinsPerMinute || 0),
    baseCoinRatePerMinute: baseRate,
    isVipRate: vip,
    startedAt: row.startedAt,
    ringingAt: row.ringingAt,
    acceptedAt: row.acceptedAt,
    connectedAt: row.connectedAt,
    endedAt: row.endedAt,
    durationSeconds: row.durationSeconds || 0,
    // Server clock for both apps: billable seconds (pause excluded) at serverTime.
    billableSeconds:
      row.status === 'connected'
        ? callBilling.billableSecondsAt(row, Date.now())
        : Number(row.durationSeconds) || 0,
    paused: row.pauseStartedAt != null,
    // Same deadline for both apps: the moment the connection dropped + the reconnect grace.
    pauseStartedAt: row.pauseStartedAt || null,
    reconnectDeadlineAt: row.pauseStartedAt
      ? new Date(
          new Date(row.pauseStartedAt).getTime() + callBilling.RECONNECT_GRACE_MS,
        ).toISOString()
      : null,
    serverTime: new Date().toISOString(),
    billedMinutes: billed,
    coinsCharged: row.coinsCharged || 0,
    giftsCoinsCharged,
    receiverGiftCoinsCredited: Number(row.receiverGiftCoinsCredited || 0),
    gifts,
    receiverCoinsCredited: Number(row.receiverCoinsCredited || 0),
    receiverEarningsInr: Number(row.receiverEarningsInr || 0),
    welcomeMinutesUsed: row.welcomeMinutesUsed || 0,
    rewardCoinsUsed: row.rewardCoinsUsed || 0,
    walletCoinsUsed: row.walletCoinsUsed || 0,
    vipSavedCoins: vip ? Math.max(0, (baseRate - rate) * billed) : 0,
    endReason: row.endReason || null,
    redirectedFrom: row.providerPayload?.redirectedFrom || null,
    caller: row.callerSnapshot || {},
    receiver: row.receiverSnapshot || {},
  };
  if (caller) {
    payload.remainingMinutes = remainingMinutesForCaller(caller, rate);
    payload.availableCoins = availableCoinsForCaller(caller);
    payload.welcomeTalkMinutes = Number(caller.welcomeTalkMinutes || 0);
  }
  if (includeProvider) {
    payload.providerPayload = row.providerPayload || {};
  }
  return payload;
}

/** Sign snapshot avatar keys so clients can render receiver/caller photos. */
async function hydrateCallAvatars(payload) {
  const storageService = require('./storage.service');
  const receiverUrl = payload?.receiver?.avatarUrl || '';
  const callerUrl = payload?.caller?.avatarUrl || '';
  const [receiverAvatar, callerAvatar] = await storageService.mapAccessUrls([
    receiverUrl,
    callerUrl,
  ]);
  return {
    ...payload,
    caller: {
      ...(payload.caller || {}),
      avatarUrl: callerAvatar || callerUrl || '',
    },
    receiver: {
      ...(payload.receiver || {}),
      avatarUrl: receiverAvatar || receiverUrl || '',
    },
  };
}

async function publicCallHydrated(doc, opts = {}) {
  return hydrateCallAvatars(publicCall(doc, opts));
}

async function attachCallerBalance(callDoc) {
  const caller = await Caller.findOne({id: callDoc.callerId}).lean();
  const payload = await publicCallHydrated(callDoc, {caller});
  if (!payload || payload.remainingMinutes == null) {
    return payload;
  }
  // payload.remainingMinutes = whole minutes the balance pays for, after minutes already charged.
  // Talk time on the billing clock (pauses stop it): minutes charged so far cover
  // billedMinutes * 60 seconds, so the time left is the balance plus the rest of that paid time.
  if (callDoc.status === 'connected' && callDoc.connectedAt) {
    const billable = callBilling.billableSecondsAt(callDoc, Date.now());
    const seconds = Math.max(
      0,
      Math.round(payload.remainingMinutes * 60 + 60 * (Number(callDoc.billedMinutes) || 0) - billable),
    );
    payload.remainingSeconds = seconds;
    payload.remainingMinutes = Math.floor(seconds / 60);
  } else {
    payload.remainingSeconds = payload.remainingMinutes * 60;
  }
  return payload;
}

// [call-diag] Temporary: identifies this process so logs from several instances can be told apart.
const DIAG_INSTANCE_ID = `pid${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

// [call-diag] Temporary: record what the server sent for the accept events, and how many
// caller sockets acknowledged receipt. Writes are fire-and-forget and never affect the call.
function recordAcceptDelivery(callId, key, value) {
  Call.updateOne({id: callId}, {$set: {[`acceptDelivery.${key}`]: value}}).catch(() => undefined);
}

function recordAcceptAck(callId, key, replies, err) {
  Call.updateOne(
    {id: callId},
    {
      $set: {
        [`acceptDelivery.${key}.ackCount`]: Array.isArray(replies) ? replies.length : 0,
        [`acceptDelivery.${key}.ackErr`]: err ? String(err.message || 'timeout') : null,
      },
    },
  ).catch(() => undefined);
}

function emitToParticipants(call, event, extra = {}, receiverExtra = {}) {
  const io = getIo();
  if (!io || !call) {
    return;
  }
  const diagKey =
    event === 'call:accepted' ? 'accepted' : event === 'call:connected' ? 'connected' : null;
  const callerRoom = `caller:${call.callerId}`;
  const callerEmit = (payload) => {
    if (!diagKey) {
      io.to(callerRoom).emit(event, payload);
      return;
    }
    const size = io.sockets.adapter.rooms.get(callerRoom)?.size ?? 0;
    console.log(
      `[call-diag] ${event} callId=${call.id} instance=${DIAG_INSTANCE_ID} room=${callerRoom} size=${size}`,
    );
    recordAcceptDelivery(call.id, diagKey, {
      room: callerRoom,
      size,
      instance: DIAG_INSTANCE_ID,
      at: new Date(),
      ackCount: null,
    });
    // Old app builds never call the ack, so the callback just reports 0 after the timeout.
    io.to(callerRoom)
      .timeout(4000)
      .emit(event, payload, (err, replies) => {
        recordAcceptAck(call.id, diagKey, replies, err);
      });
  };
  publicCallHydrated(call)
    .then(hydrated => {
      const payload = {...hydrated, ...extra};
      callerEmit(payload);
      io.to(`receiver:${call.receiverId}`).emit(event, {...payload, ...receiverExtra});
    })
    .catch(() => {
      const payload = {...publicCall(call), ...extra};
      callerEmit(payload);
      io.to(`receiver:${call.receiverId}`).emit(event, {...payload, ...receiverExtra});
    });
}

function scheduleQueueAfterReceiverFree(receiverId, call = null) {
  try {
    const callQueueService = require('./callQueue.service');
    if (call?.providerPayload?.isCallback || call?.providerPayload?.queueId) {
      callQueueService
        .completeCallbackAttempt(call)
        .catch(() => undefined);
    } else {
      callQueueService.scheduleProcessQueue(receiverId, 5_000);
    }
  } catch {
    /* optional */
  }
  try {
    const chatService = require('./chat.service');
    chatService
      .broadcastPresenceForUser('receiver', receiverId, true)
      .catch(() => undefined);
  } catch {
    /* optional */
  }
}

function clearLimitTimer(callId) {
  const timer = limitTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    limitTimers.delete(callId);
  }
}

/**
 * Ends the call once CALL_TIME_LIMIT_SECONDS of billable time have passed.
 * Paused (disconnected) time does not count, so the limit is re-checked then.
 */
function scheduleCallTimeLimit(call, delayMs = CALL_TIME_LIMIT_SECONDS * 1000) {
  clearLimitTimer(call.id);
  const timer = setTimeout(() => {
    limitTimers.delete(call.id);
    checkTimeLimit(call.id).catch(err =>
      console.error('[call.timeLimit]', err?.message || err),
    );
  }, Math.max(1000, delayMs));
  limitTimers.set(call.id, timer);
}

async function checkTimeLimit(callId) {
  const outcome = await withBillingLock(callId, async call => {
    if (call.status !== 'connected' || !call.connectedAt) {
      return {skip: true};
    }
    const billable = callBilling.billableSecondsAt(call, Date.now());
    if (billable < CALL_TIME_LIMIT_SECONDS) {
      return {again: (CALL_TIME_LIMIT_SECONDS - billable) * 1000 + 250};
    }
    // Past the limit: keep going while the caller can pay for the next minute.
    // Billing (tickLocked) ends the call with insufficient_coins when they can't.
    if (await callerCanContinue(call)) {
      return {again: LIMIT_RECHECK_MS};
    }
    await settleAndEndLocked(call, {endReason: 'time_limit', endAtMs: Date.now()});
    return {ended: true, call};
  });
  if (outcome.busy) {
    // Another settlement holds the lock; check again shortly.
    scheduleCallTimeLimit({id: callId}, 1000);
  }
  if (outcome.again) {
    scheduleCallTimeLimit({id: callId}, outcome.again);
  }
  if (outcome.ended) {
    await afterCallEnded(outcome.call);
  }
}

function clearRingTimer(callId) {
  const timer = ringTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(callId);
  }
}

function scheduleRingTimeout(callId) {
  clearRingTimer(callId);
  const timer = setTimeout(() => {
    ringTimers.delete(callId);
    markMissed(callId).catch(() => undefined);
  }, RING_TIMEOUT_MS);
  ringTimers.set(callId, timer);
}

/**
 * Force-close a stuck call so the receiver is not permanently "busy".
 * Skips coin billing — these are abandoned sessions.
 */
async function forceCloseCall(call, endReason) {
  if (!call || !ACTIVE_STATUSES.includes(call.status)) {
    return call;
  }
  clearRingTimer(call.id);
  clearLimitTimer(call.id);
  const now = new Date();
  const wasRinging = call.status === 'ringing';
  if (!wasRinging && call.connectedAt) {
    // Connected call: settle under the billing lock, like every other end.
    // The final partial minute is rounded up (4:02 -> 5 min) and the receiver
    // credit follows the same billedMinutes. Pause time is not billed.
    const settled = await withBillingLock(call.id, async locked => {
      if (!ACTIVE_STATUSES.includes(locked.status)) {
        return null;
      }
      await settleAndEndLocked(locked, {
        endReason: endReason || 'stale',
        endAtMs: now.getTime(),
      });
      return locked;
    });
    if (!settled || settled.busy || settled.missing) {
      // Already ended, or a settlement holding the lock will end it.
      return call;
    }
    call = settled;
  } else {
    if (wasRinging) {
      call.status = 'missed';
      call.endReason = endReason || 'missed';
    } else {
      call.status = 'ended';
      call.endReason = endReason || 'stale';
    }
    call.endedAt = now;
    try {
      await call.save();
    } catch (err) {
      // Fallback if an unexpected endReason fails schema validation.
      call.endReason = wasRinging ? 'missed' : 'timeout';
      await call.save();
    }
  }
  if (!wasRinging && call.endReason === 'stale') {
    // Accepted but media never connected, or heartbeats stopped mid-call.
    require('./failureEvent.service').recordServerFailure('call', 'connection', {
      refId: call.id,
      userId: call.callerId,
      stage: call.connectedAt ? 'call_dropped' : 'never_connected',
    });
  }
  if (wasRinging) {
    emitToParticipants(call, 'call:missed');
    if (call.receiverId) {
      Receiver.updateOne(
        {id: call.receiverId},
        {$inc: {missedCalls: 1}},
      ).catch(() => undefined);
    }
    try {
      const notificationService = require('./notification.service');
      const callerName = call.callerSnapshot?.name || 'A caller';
      await notificationService.notifyReceiverMissedCall({
        receiverId: call.receiverId,
        callerName,
        callId: call.id,
        callerId: call.callerId,
      });
      // Tell the caller their call went unanswered.
      await notificationService.createForCaller({
        callerId: call.callerId,
        type: 'missed_call',
        title: 'Call not answered',
        body: 'The receiver did not pick up. Try again in a little while.',
        data: {callId: call.id, receiverId: call.receiverId},
        pushKey: `missed:${call.id}`,
      });
    } catch {
      /* optional */
    }
  }
  emitToParticipants(call, 'call:ended');
  scheduleQueueAfterReceiverFree(call.receiverId, call);
  require('./receiverRouting.service')
    .clearReceiverBusyIfIdle(call.receiverId)
    .catch(() => undefined);
  return call;
}
async function sweepStaleActiveCalls({receiverId, callerId} = {}) {
  const filter = {status: {$in: ACTIVE_STATUSES}};
  if (receiverId) {
    filter.receiverId = receiverId;
  }
  if (callerId) {
    filter.callerId = callerId;
  }
  const rows = await Call.find(filter);
  const now = Date.now();
  let closed = 0;
  for (const call of rows) {
    if (call.status === 'ringing') {
      const ringingAt = new Date(
        call.ringingAt || call.createdAt || 0,
      ).getTime();
      if (now - ringingAt >= RING_TIMEOUT_MS) {
        await forceCloseCall(call, 'missed');
        closed += 1;
      }
      continue;
    }
    if (call.status === 'accepted') {
      const acceptedAt = new Date(
        call.acceptedAt || call.updatedAt || call.createdAt || 0,
      ).getTime();
      if (now - acceptedAt >= 60_000) {
        await forceCloseCall(call, 'stale');
        closed += 1;
      }
      continue;
    }
    if (call.status === 'connected') {
      const hbSource =
        call.lastHeartbeatAt || call.connectedAt || call.updatedAt;
      const hbAt = new Date(hbSource || 0).getTime();
      if (now - hbAt >= STALE_CONNECTED_MS) {
        await forceCloseCall(call, 'stale');
        closed += 1;
      }
    }
  }
  return closed;
}

/**
 * Drop leftover active calls for a receiver so Busy cannot stick on discover.
 * When force=true (going offline), close every active call including live ones.
 */
async function releaseReceiverForOnline(receiverId, {force = false} = {}) {
  const rid = String(receiverId || '').trim();
  if (!rid) {
    return 0;
  }
  await sweepStaleActiveCalls({receiverId: rid});
  const rows = await Call.find({
    receiverId: rid,
    status: {$in: ACTIVE_STATUSES},
  });
  const now = Date.now();
  let closed = 0;
  for (const call of rows) {
    if (
      !force &&
      call.status === 'connected' &&
      call.lastHeartbeatAt
    ) {
      const age = now - new Date(call.lastHeartbeatAt).getTime();
      if (age < 30_000) {
        continue;
      }
    }
    await forceCloseCall(
      call,
      call.status === 'ringing'
        ? 'missed'
        : force
          ? 'receiver_went_offline'
          : 'receiver_went_online',
    );
    closed += 1;
  }
  return closed;
}

/**
 * Receiver IDs that are truly on a live call right now.
 * Runs a stale sweep first so abandoned rows cannot mark Busy forever.
 */
async function getBusyReceiverIds(receiverIds = []) {
  const ids = Array.isArray(receiverIds)
    ? receiverIds.map(id => String(id)).filter(Boolean)
    : [];
  if (!ids.length) {
    return new Set();
  }
  await sweepStaleActiveCalls();
  const rows = await Call.find({
    receiverId: {$in: ids},
    status: {$in: ACTIVE_STATUSES},
  })
    .select(
      'id receiverId status ringingAt acceptedAt connectedAt lastHeartbeatAt createdAt updatedAt',
    )
    .lean();
  const now = Date.now();
  const busy = new Set();
  for (const row of rows) {
    const rid = String(row.receiverId || '');
    if (!rid) {
      continue;
    }
    if (row.status === 'ringing') {
      const at = new Date(row.ringingAt || row.createdAt || 0).getTime();
      if (now - at < RING_TIMEOUT_MS) {
        busy.add(rid);
      } else {
        const doc = await Call.findOne({id: row.id});
        if (doc) {
          await forceCloseCall(doc, 'timeout');
        }
      }
      continue;
    }
    if (row.status === 'accepted') {
      const at = new Date(
        row.acceptedAt || row.updatedAt || row.createdAt || 0,
      ).getTime();
      if (now - at < 60_000) {
        busy.add(rid);
      } else {
        const doc = await Call.findOne({id: row.id});
        if (doc) {
          await forceCloseCall(doc, 'timeout');
        }
      }
      continue;
    }
    if (row.status === 'connected') {
      const at = new Date(
        row.lastHeartbeatAt || row.connectedAt || row.updatedAt || 0,
      ).getTime();
      if (now - at < STALE_CONNECTED_MS) {
        busy.add(rid);
      } else {
        const doc = await Call.findOne({id: row.id});
        if (doc) {
          await forceCloseCall(doc, 'timeout');
        }
      }
    }
  }
  return busy;
}

/** True when the caller can pay for the call's next minute (welcome minutes or coins). */
async function callerCanContinue(call) {
  const caller = await Caller.findOne({id: call.callerId}).lean();
  if (!caller) return false;
  const result = await assertCanAffordMinute(caller, call.coinRatePerMinute);
  return result.ok;
}

async function assertCanAffordMinute(caller, coinRate) {
  const welcome = Number(caller.welcomeTalkMinutes || 0);
  if (welcome > 0) {
    return {ok: true, source: 'welcome'};
  }
  // All three coin pools count, the same as the remaining-time shown to the caller.
  if (spendableCoins(caller) >= coinRate) {
    return {ok: true, source: 'pooled'};
  }
  return {ok: false, source: null};
}

/** Promo + daily reward + purchased wallet coins: the single balance the app shows. */
function spendableCoins(caller) {
  return (
    Math.max(0, Number(caller.promoCoins) || 0) +
    Math.max(0, Number(caller.rewardCoins) || 0) +
    Math.max(0, Number(caller.coins) || 0)
  );
}

/**
 * Bills whole minutes, rounded up from the first second: 1 sec = 1 min,
 * 63 sec = 2 min. Free welcome minutes are used first (chargeOneMinute), then
 * coins. Mutates call and caller (caller must be saved after).
 * Returns {ok: false} when a minute could not be paid.
 */
function settleCallBilling(call, caller) {
  const dur = Math.max(0, Number(call.durationSeconds) || 0);
  const wanted = dur > 0 ? Math.ceil(dur / 60) : 0;
  let ok = true;
  while ((call.billedMinutes || 0) < wanted) {
    const charged = chargeOneMinute(caller, call.coinRatePerMinute, call);
    if (!charged.ok) {
      ok = false;
      break;
    }
  }
  return {ok};
}

/**
 * Charge one billable minute. Mutates caller doc; caller must save after.
 */
function chargeOneMinute(caller, coinRate, call) {
  const welcome = Number(caller.welcomeTalkMinutes || 0);
  if (welcome > 0) {
    caller.welcomeTalkMinutes = welcome - 1;
    call.welcomeMinutesUsed = (call.welcomeMinutesUsed || 0) + 1;
    call.billedMinutes = (call.billedMinutes || 0) + 1;
    return {ok: true, source: 'welcome', exhausted: caller.welcomeTalkMinutes <= 0};
  }

  // Draw one minute across the pools in order: promo, then reward, then wallet.
  // Pools are combined so a minute is billable whenever the shown balance covers it.
  if (spendableCoins(caller) < coinRate) {
    return {ok: false, source: null};
  }
  const promo = Math.max(0, Number(caller.promoCoins) || 0);
  const reward = Math.max(0, Number(caller.rewardCoins) || 0);
  const wallet = Math.max(0, Number(caller.coins) || 0);
  const fromPromo = Math.min(promo, coinRate);
  const fromReward = Math.min(reward, coinRate - fromPromo);
  const fromWallet = coinRate - fromPromo - fromReward;

  caller.promoCoins = promo - fromPromo;
  caller.rewardCoins = reward - fromReward;
  caller.coins = wallet - fromWallet;
  call.promoCoinsUsed = (call.promoCoinsUsed || 0) + fromPromo;
  call.rewardCoinsUsed = (call.rewardCoinsUsed || 0) + fromReward;
  call.walletCoinsUsed = (call.walletCoinsUsed || 0) + fromWallet;
  call.coinsCharged = (call.coinsCharged || 0) + coinRate;
  call.billedMinutes = (call.billedMinutes || 0) + 1;
  return {ok: true, source: 'pooled'};

  return {ok: false, source: null};
}

/**
 * Credit receiver for billed minutes at level-based share (50% of category rate) → INR.
 * Mutates call counters; call must be saved by caller.
 */
async function syncReceiverCallEarnings(call) {
  const {config} = require('../config');
  // Share comes from the receiver's level (admin call rates); unknown receiver = no credit.
  let share = 0;
  if (call.receiverId) {
    try {
      const receiver = await Receiver.findOne({id: call.receiverId})
        .select('level')
        .lean();
      if (receiver) {
        share = receiverSharePerMinute(receiver.level);
      }
    } catch {
      // keep share at 0
    }
  }
  const expected = Math.max(0, Number(call.billedMinutes) || 0) * share;
  const already = Math.max(0, Number(call.receiverCoinsCredited) || 0);
  const delta = expected - already;
  if (delta <= 0 || !call.receiverId) {
    return {ok: true, creditedCoins: 0, amountInr: 0};
  }

  // Claim these minutes first (compare-and-set). If an overlapping run already
  // claimed them, this one does nothing, so the receiver is never credited twice.
  const claim = await Call.updateOne(
    {id: call.id, receiverCoinsCredited: already},
    {$set: {receiverCoinsCredited: already + delta}},
  );
  if (claim.modifiedCount !== 1) {
    const fresh = await Call.findOne({id: call.id})
      .select('receiverCoinsCredited receiverEarningsInr')
      .lean();
    call.receiverCoinsCredited = Number(fresh?.receiverCoinsCredited) || 0;
    call.receiverEarningsInr = Number(fresh?.receiverEarningsInr) || 0;
    return {ok: true, creditedCoins: 0, amountInr: 0};
  }

  const earningsService = require('./earnings.service');
  let credit;
  try {
    credit = await earningsService.creditReceiverFromCoins({
    receiverId: call.receiverId,
    callerId: call.callerId,
    coins: delta,
    source: 'video_call',
    referenceId: call.id,
    meta: {
      callId: call.id,
      billedMinutes: call.billedMinutes,
      sharePerMinute: share,
    },
    });
  } catch (err) {
    // The credit did not happen: release the claim so the minutes can be retried.
    await Call.updateOne(
      {id: call.id},
      {$set: {receiverCoinsCredited: already}},
    ).catch(() => undefined);
    throw err;
  }

  call.receiverCoinsCredited = already + delta;
  call.receiverEarningsInr =
    Number(call.receiverEarningsInr || 0) + Number(credit.amountInr || 0);


  return {
    ok: true,
    creditedCoins: delta,
    amountInr: credit.amountInr || 0,
  };
}

/** Takes the per-call billing lock atomically. False if another settlement holds it. */
async function acquireBillingLock(callId) {
  const now = new Date();
  const res = await Call.updateOne(
    {
      id: callId,
      $or: [{billingLockUntil: null}, {billingLockUntil: {$lt: now}}],
    },
    {$set: {billingLockUntil: new Date(now.getTime() + BILLING_LOCK_MS)}},
  );
  return res.modifiedCount === 1;
}

async function releaseBillingLock(callId) {
  await Call.updateOne({id: callId}, {$set: {billingLockUntil: null}}).catch(
    () => undefined,
  );
}

/**
 * Runs fn(freshCall) while holding the call's billing lock, so overlapping
 * heartbeats, sweeps and end requests settle the call one at a time.
 * Returns {busy: true} or {missing: true} when the lock or call is unavailable.
 */
async function withBillingLock(callId, fn, {retries = 20, delayMs = 100} = {}) {
  let locked = false;
  for (let i = 0; i <= retries && !locked; i += 1) {
    locked = await acquireBillingLock(callId);
    if (!locked) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  if (!locked) {
    return {busy: true};
  }
  try {
    const call = await Call.findOne({id: callId});
    if (!call) {
      return {missing: true};
    }
    return await fn(call);
  } finally {
    await releaseBillingLock(callId);
  }
}

function walletSnapshot(caller) {
  return Object.fromEntries(
    WALLET_FIELDS.map(field => [field, Number(caller[field]) || 0]),
  );
}

/**
 * Writes only the wallet changes billing made, as atomic increments, so a
 * recharge or reward that happened meanwhile is never overwritten.
 */
async function persistCallerWalletChange(callerId, before, callerDoc) {
  const after = walletSnapshot(callerDoc);
  const $inc = {};
  for (const field of WALLET_FIELDS) {
    const delta = after[field] - before[field];
    if (delta !== 0) {
      $inc[field] = delta;
    }
  }
  if (Object.keys($inc).length > 0) {
    await Caller.updateOne({id: callerId}, {$inc});
  }
}

async function findActiveForUser(auth) {
  if (auth.role === 'receiver') {
    await sweepStaleActiveCalls({receiverId: auth.receiverId});
  } else {
    await sweepStaleActiveCalls({callerId: auth.userId});
  }
  const filter =
    auth.role === 'receiver'
      ? {receiverId: auth.receiverId, status: {$in: ACTIVE_STATUSES}}
      : {callerId: auth.userId, status: {$in: ACTIVE_STATUSES}};
  return Call.findOne(filter).sort({startedAt: -1});
}

async function startCall(auth, receiverId) {
  if (auth.role !== 'caller') {
    const err = new Error('Only callers can start a call.');
    err.statusCode = 403;
    throw err;
  }
  return createRingingCall(auth.userId, String(receiverId || '').trim(), {
    fulfillQueue: true,
    allowFailover: true,
  });
}

/**
 * System/receiver-triggered callback: ring the next queued caller → receiver.
 */
async function createCallbackCall(callerId, receiverId, {queueId = null} = {}) {
  return createRingingCall(String(callerId || '').trim(), String(receiverId || '').trim(), {
    fulfillQueue: false,
    isCallback: true,
    allowFailover: false,
    queueId,
  });
}

async function createRingingCall(
  callerId,
  rid,
  {
    fulfillQueue = true,
    isCallback = false,
    queueId = null,
    allowFailover = false,
    redirectedFrom = null,
  } = {},
) {
  if (!callerId || !rid) {
    const err = new Error('callerId and receiverId are required.');
    err.statusCode = 400;
    throw err;
  }

  const existingCaller = await Call.findOne({
    callerId,
    status: {$in: ACTIVE_STATUSES},
  });
  if (existingCaller) {
    const err = new Error('Caller already has an active call.');
    err.statusCode = 409;
    err.call = publicCall(existingCaller);
    throw err;
  }

  await sweepStaleActiveCalls({receiverId: rid});

  const routing = require('./receiverRouting.service');
  const [caller, receiver] = await Promise.all([
    Caller.findOne({id: callerId}),
    Receiver.findOne({id: rid}),
  ]);
  if (!caller) {
    const err = new Error('Caller not found.');
    err.statusCode = 404;
    throw err;
  }
  if (caller.isBlocked) {
    const err = new Error('Caller is blocked.');
    err.statusCode = 403;
    err.code = 'caller_blocked';
    throw err;
  }
  if (!receiver) {
    const err = new Error('Receiver is not available.');
    err.statusCode = 404;
    throw err;
  }
  if (receiver.status === 'inactive') {
    const err = new Error(
      'This Receiver is Blocked due to Policy Misconduct',
    );
    err.statusCode = 403;
    err.code = 'receiver_blocked';
    throw err;
  }
  if (receiver.status !== 'active') {
    const err = new Error('Receiver is not available.');
    err.statusCode = 404;
    throw err;
  }

  // The receiver's switch decides availability; an app in the background does not count as offline.
  const targetOnline = Boolean(receiver.isOnline);

  const receiverBusy = await Call.findOne({
    receiverId: rid,
    status: {$in: ACTIVE_STATUSES},
  });

  // Ideal-profile failover (profile/manual calls only — not random/callback).
  if (allowFailover && routing.isIdealProfile(receiver)) {
    if (!targetOnline) {
      const altId = await routing.pickIdleSameLevelReceiver(receiver.level, {
        excludeId: rid,
        callerId,
        nonIdealOnly: false,
      });
      if (altId) {
        return createRingingCall(callerId, altId, {
          fulfillQueue,
          isCallback: false,
          allowFailover: false,
          redirectedFrom: rid,
          queueId,
        });
      }
      const err = new Error('Receiver is currently Offline');
      err.statusCode = 409;
      err.code = 'receiver_offline';
      throw err;
    }

    if (receiverBusy) {
      const busyMs = await routing.continuousBusyMs(rid);
      if (busyMs >= routing.BUSY_FAILOVER_MS) {
        const altId = await routing.pickIdleSameLevelReceiver(receiver.level, {
          excludeId: rid,
          callerId,
          nonIdealOnly: true,
        });
        if (altId) {
          return createRingingCall(callerId, altId, {
            fulfillQueue,
            isCallback: false,
            allowFailover: false,
            redirectedFrom: rid,
            queueId,
          });
        }
      }
      const err = new Error('Receiver is busy on another call.');
      err.statusCode = 409;
      err.code = 'receiver_busy';
      throw err;
    }
  } else {
    if (receiverBusy) {
      const err = new Error('Receiver is busy on another call.');
      err.statusCode = 409;
      err.code = 'receiver_busy';
      throw err;
    }
    if (!targetOnline) {
      const err = new Error('Receiver is currently Offline');
      err.statusCode = 409;
      err.code = 'receiver_offline';
      throw err;
    }
  }

  try {
    const ChatBlock = require('../models/ChatBlock');
    const blocked = await ChatBlock.findOne({
      $or: [
        {
          blockerRole: 'caller',
          blockerId: callerId,
          blockedRole: 'receiver',
          blockedId: rid,
        },
        {
          blockerRole: 'receiver',
          blockerId: rid,
          blockedRole: 'caller',
          blockedId: callerId,
        },
      ],
    }).lean();
    if (blocked) {
      const err = new Error(
        'This Receiver is Blocked due to Policy Misconduct',
      );
      err.statusCode = 403;
      err.code = 'receiver_blocked';
      throw err;
    }
  } catch (error) {
    if (error?.code === 'receiver_blocked') {
      throw error;
    }
    // ChatBlock model missing — ignore
  }

  const coinRate = resolveCoinRate(caller, receiver.level);
  const afford = await assertCanAffordMinute(caller, coinRate);
  if (!afford.ok) {
    const err = new Error(
      'Not enough coins or free minutes to start a video call.',
    );
    err.statusCode = 402;
    err.code = 'insufficient_coins';
    throw err;
  }

  const agoraVideo = require('./agoraVideo.service');
  const storageService = require('./storage.service');
  const videoProvider = agoraVideo.resolveVideoProvider();

  const {getCallerFacingIdentity} = require('./receiver.service');
  const callerFacing = await getCallerFacingIdentity(receiver);
  const receiverAvatar = callerFacing.imageUrl || '';
  const [callerAvatar] = await storageService.mapAccessUrls(
    caller.avatarUrl ? [caller.avatarUrl] : [],
  );

  const call = await Call.create({
    callerId,
    receiverId: rid,
    status: 'ringing',
    provider: videoProvider,
    providerPayload: {
      mode: videoProvider,
      isCallback: Boolean(isCallback),
      queueId: queueId || null,
      redirectedFrom: redirectedFrom || null,
    },
    coinRatePerMinute: coinRate,
    receiverCoinsPerMinute: receiverFinalCoinsPerMinute(receiver.level),
    callerSnapshot: {
      name: caller.name || 'Caller',
      avatarUrl: callerAvatar || caller.avatarUrl || '',
      city: caller.city || caller.location || '',
      isVip: Boolean(
        caller.vipExpiresAt &&
          new Date(caller.vipExpiresAt).getTime() > Date.now(),
      ),
    },
    receiverSnapshot: {
      name: callerFacing.name || 'Receiver',
      avatarUrl: receiverAvatar || '',
      age: receiver.age || null,
    },
  });

  call.providerPayload = {
    ...agoraVideo.buildProviderPayload(call.id),
    isCallback: Boolean(isCallback),
    queueId: queueId || null,
    redirectedFrom: redirectedFrom || null,
  };
  call.markModified('providerPayload');
  await call.save();

  await routing.markReceiverBusy(rid).catch(() => undefined);

  if (fulfillQueue) {
    try {
      const callQueueService = require('./callQueue.service');
      await callQueueService.fulfillQueueEntry(callerId, rid);
    } catch {
      /* queue optional */
    }
  }

  emitToParticipants(call, 'call:incoming', {isCallback: Boolean(isCallback)});
  emitToParticipants(call, 'call:ringing', {isCallback: Boolean(isCallback)});
  scheduleRingTimeout(call.id);
  // Fallback for a backgrounded or closed receiver app. Skipped for auto-callbacks, where the receiver is the caller.
  if (!isCallback) {
    require('./pushNotification.service')
      .sendIncomingCallPush(call.id)
      .catch(err => console.error('[push.incomingCall]', err.message || err));
  }
  try {
    const chatService = require('./chat.service');
    chatService
      .broadcastReceiverDiscoverStatus(rid, 'busy')
      .catch(() => undefined);
  } catch {
    /* optional */
  }

  return publicCallHydrated(call, {caller});
}

/**
 * Pick any online, free receiver at random and start a video call.
 */
async function startRandomCall(auth) {
  if (auth.role !== 'caller') {
    const err = new Error('Only callers can start a call.');
    err.statusCode = 403;
    throw err;
  }

  const existing = await findActiveForUser(auth);
  if (existing) {
    const err = new Error('You already have an active call.');
    err.statusCode = 409;
    err.call = publicCall(existing);
    throw err;
  }

  const callerId = auth.userId;
  await sweepStaleActiveCalls();
  const busyRows = await Call.find({status: {$in: ACTIVE_STATUSES}})
    .select('receiverId')
    .lean();
  const busyIds = new Set(busyRows.map(row => String(row.receiverId)));

  let blockedIds = new Set();
  try {
    const ChatBlock = require('../models/ChatBlock');
    const blocks = await ChatBlock.find({
      $or: [
        {blockerRole: 'caller', blockerId: callerId, blockedRole: 'receiver'},
        {blockerRole: 'receiver', blockedRole: 'caller', blockedId: callerId},
      ],
    })
      .select('blockerId blockedId blockerRole')
      .lean();
    blockedIds = new Set(
      blocks.map(row =>
        row.blockerRole === 'caller'
          ? String(row.blockedId)
          : String(row.blockerId),
      ),
    );
  } catch {
    /* optional */
  }

  const candidates = await Receiver.find({
    status: 'active',
    isOnline: true,
  })
    .select('id photos')
    .lean();

  const {getConnectedReceiverIds} = require('../realtime/io');
  const connectedIds = getConnectedReceiverIds();

  const available = candidates.filter(row => {
    const id = String(row.id);
    if (busyIds.has(id) || blockedIds.has(id)) {
      return false;
    }
    if (connectedIds instanceof Set && !connectedIds.has(id)) {
      return false;
    }
    const photos = Array.isArray(row.photos) ? row.photos : [];
    return photos.length > 0;
  });

  if (!available.length) {
    const err = new Error(
      'No receivers are available right now. Try again in a moment.',
    );
    err.statusCode = 404;
    err.code = 'no_receivers_available';
    throw err;
  }

  // Shuffle and try a few in case of race (someone goes busy mid-request).
  for (let i = available.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = available[i];
    available[i] = available[j];
    available[j] = tmp;
  }

  let lastError = null;
  const maxAttempts = Math.min(available.length, 5);
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      return await createRingingCall(auth.userId, available[i].id, {
        fulfillQueue: true,
        allowFailover: false,
      });
    } catch (error) {
      lastError = error;
      if (
        error?.code === 'receiver_busy' ||
        error?.code === 'receiver_offline' ||
        error?.code === 'receiver_blocked'
      ) {
        continue;
      }
      throw error;
    }
  }

  if (lastError) {
    throw lastError;
  }
  const err = new Error(
    'No receivers are available right now. Try again in a moment.',
  );
  err.statusCode = 404;
  err.code = 'no_receivers_available';
  throw err;
}

async function acceptCall(auth, callId) {
  const isReceiver = auth.role === 'receiver';
  const isCaller = auth.role === 'caller';
  if (!isReceiver && !isCaller) {
    const err = new Error('Only call participants can accept.');
    err.statusCode = 403;
    throw err;
  }

  const filter = isReceiver
    ? {id: callId, receiverId: auth.receiverId}
    : {id: callId, callerId: auth.userId};
  const call = await Call.findOne(filter);
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }

  // Callers may only accept auto-callback rings (receiver calling them back).
  if (isCaller && !call.providerPayload?.isCallback) {
    const err = new Error('Only the receiver can accept this call.');
    err.statusCode = 403;
    throw err;
  }

  if (call.status !== 'ringing') {
    const err = new Error(`Call cannot be accepted from status ${call.status}.`);
    err.statusCode = 409;
    throw err;
  }

  clearRingTimer(call.id);
  const now = new Date();
  call.status = 'connected';
  call.acceptedAt = now;
  call.connectedAt = now;
  call.lastHeartbeatAt = now;
  await call.save();
  scheduleCallTimeLimit(call);

  if (isReceiver && call.receiverId) {
    Receiver.updateOne(
      {id: call.receiverId},
      {$inc: {answeredCalls: 1}},
    ).catch(() => undefined);
  }

  // First minute charged when call connects (under the billing lock, like every settlement).
  const charge = await withBillingLock(call.id, async locked => {
    const caller = await Caller.findOne({id: locked.callerId});
    if (!caller) {
      return {ok: true};
    }
    const before = walletSnapshot(caller);
    const charged = chargeOneMinute(caller, locked.coinRatePerMinute, locked);
    if (!charged.ok) {
      locked.status = 'ended';
      locked.endedAt = now;
      locked.endReason = 'insufficient_coins';
      await locked.save();
      notifyCallerLowBalance(locked.callerId, locked.id);
      return {ok: false};
    }
    await persistCallerWalletChange(locked.callerId, before, caller);
    await syncReceiverCallEarnings(locked);
    await locked.save();
    return {ok: true};
  });
  if (charge.busy || charge.missing) {
    const err = new Error('Call is busy, try again.');
    err.statusCode = 409;
    throw err;
  }
  if (!charge.ok) {
    emitToParticipants(call, 'call:ended');
    const err = new Error('Caller ran out of coins.');
    err.statusCode = 402;
    throw err;
  }

  const latest = (await Call.findOne({id: call.id})) || call;
  const caller = await Caller.findOne({id: call.callerId});
  emitToParticipants(latest, 'call:accepted');
  emitToParticipants(latest, 'call:connected');
  return publicCallHydrated(latest, {caller});
}

async function rejectCall(auth, callId) {
  const isReceiver = auth.role === 'receiver';
  const isCaller = auth.role === 'caller';
  if (!isReceiver && !isCaller) {
    const err = new Error('Only call participants can reject.');
    err.statusCode = 403;
    throw err;
  }

  const filter = isReceiver
    ? {id: callId, receiverId: auth.receiverId}
    : {id: callId, callerId: auth.userId};
  const call = await Call.findOne(filter);
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }

  if (isCaller && !call.providerPayload?.isCallback) {
    const err = new Error('Only the receiver can reject this call.');
    err.statusCode = 403;
    throw err;
  }

  if (call.status !== 'ringing') {
    const err = new Error('Call is not ringing.');
    err.statusCode = 409;
    throw err;
  }

  clearRingTimer(call.id);
  call.status = 'rejected';
  call.endedAt = new Date();
  call.endReason = 'rejected';
  await call.save();
  if (isReceiver && call.receiverId) {
    Receiver.updateOne(
      {id: call.receiverId},
      {$inc: {missedCalls: 1}},
    ).catch(() => undefined);
  }
  emitToParticipants(call, 'call:rejected');
  emitToParticipants(call, 'call:ended');
  scheduleQueueAfterReceiverFree(call.receiverId, call);
  require('./receiverRouting.service')
    .clearReceiverBusyIfIdle(call.receiverId)
    .catch(() => undefined);
  return publicCallHydrated(call);
}

async function markMissed(callId) {
  const call = await Call.findOne({id: callId, status: 'ringing'});
  if (!call) {
    return null;
  }
  call.status = 'missed';
  call.endedAt = new Date();
  call.endReason = 'missed';
  await call.save();
  if (call.receiverId) {
    Receiver.updateOne(
      {id: call.receiverId},
      {$inc: {missedCalls: 1}},
    ).catch(() => undefined);
  }
  emitToParticipants(call, 'call:missed');
  emitToParticipants(call, 'call:ended');
  try {
    const callQueueService = require('./callQueue.service');
    await callQueueService.enqueueCallerAfterMissed(
      call.callerId,
      call.receiverId,
    );
  } catch {
    /* optional */
  }
  scheduleQueueAfterReceiverFree(call.receiverId, call);
  try {
    const notificationService = require('./notification.service');
    const callerName =
      call.callerSnapshot?.name ||
      (await Caller.findOne({id: call.callerId}).select('name').lean())?.name ||
      'A caller';
    await notificationService.notifyReceiverMissedCall({
      receiverId: call.receiverId,
      callerName,
      callId: call.id,
      callerId: call.callerId,
    });
  } catch {
    /* optional */
  }
  require('./receiverRouting.service')
    .clearReceiverBusyIfIdle(call.receiverId)
    .catch(() => undefined);
  return publicCallHydrated(call);
}

async function endCall(auth, callId, reason) {
  const filter =
    auth.role === 'system'
      ? {id: callId}
      : auth.role === 'receiver'
        ? {id: callId, receiverId: auth.receiverId}
        : {id: callId, callerId: auth.userId};
  const call = await Call.findOne(filter);
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }
  if (!ACTIVE_STATUSES.includes(call.status) && call.status !== 'accepted') {
    return publicCallHydrated(call);
  }

  const endReason =
    reason ||
    (auth.role === 'receiver' ? 'receiver_hangup' : 'caller_hangup');
  const result = await withBillingLock(callId, async locked => {
    if (!ACTIVE_STATUSES.includes(locked.status) && locked.status !== 'accepted') {
      return {call: locked, alreadyEnded: true};
    }
    await settleAndEndLocked(locked, {endReason, endAtMs: Date.now()});
    return {call: locked};
  });
  if (result.busy || result.missing) {
    const err = new Error('Call is busy, try again.');
    err.statusCode = 409;
    throw err;
  }
  if (result.alreadyEnded) {
    return publicCallHydrated(result.call);
  }
  return afterCallEnded(result.call);
}

/**
 * Under the billing lock: bills exactly the billable time (pause excluded),
 * then marks the call ended. Safe to call once; callers check status first.
 */
async function settleAndEndLocked(call, {endReason, endAtMs}) {
  clearRingTimer(call.id);
  clearLimitTimer(call.id);
  const now = new Date();

  if (call.connectedAt) {
    const billable = callBilling.billableSecondsAt(call, endAtMs);
    // A call ended by the limit bills exactly the limit, even if the check ran late.
    call.durationSeconds =
      endReason === 'time_limit'
        ? Math.min(CALL_TIME_LIMIT_SECONDS, billable)
        : billable;
    const callerAtEnd = await Caller.findOne({id: call.callerId});
    if (callerAtEnd) {
      const before = walletSnapshot(callerAtEnd);
      settleCallBilling(call, callerAtEnd);
      await persistCallerWalletChange(call.callerId, before, callerAtEnd);
    }
  }

  call.status = 'ended';
  call.endedAt = now;
  call.endReason = endReason;
  if (call.connectedAt) {
    await syncReceiverCallEarnings(call);
  }
  await call.save();
  if (endReason === 'failed') {
    notifyCallEndedByNetwork(call);
  }
}

/**
 * A call that failed on the network ends for both sides at once. A side with a poor
 * connection may not get the socket event, so both get a push as a fallback.
 * Fire-and-forget: never blocks billing or the end.
 */
function notifyCallEndedByNetwork(call) {
  const pushService = require('./pushNotification.service');
  const payload = {
    title: 'Call ended',
    body: 'The call ended because the connection was lost.',
    data: {type: 'call_ended', callId: String(call.id), reason: 'network'},
  };
  if (call.callerId) {
    pushService.sendCallerPush(call.callerId, payload).catch(() => undefined);
  }
  if (call.receiverId) {
    pushService.sendReceiverPush(call.receiverId, payload).catch(() => undefined);
  }
}

/** Side effects after a call has ended (run outside the lock). */
/** The caller's coins ran out during a call: in-app notice plus push. Never blocks billing. */
function notifyCallerLowBalance(callerId, callId) {
  require('./notification.service')
    .createForCaller({
      callerId,
      type: 'out_of_coins',
      title: 'Low wallet balance',
      body: 'Your coins ran out during the call. Recharge to keep talking.',
      data: {callId},
      dedupeMinutes: 10,
      pushKey: `low-balance:${callId}`,
    })
    .catch(() => undefined);
}

async function afterCallEnded(call) {
  // Earnings are announced once per call, with the confirmed running total.
  // Per-minute credits are not announced. Dedupe on callId keeps repeat calls from duplicating it.
  if (call.receiverId && Number(call.receiverEarningsInr) > 0) {
    require('./notification.service')
      .notifyReceiverEarnings({
        receiverId: call.receiverId,
        amountInr: Number(call.receiverEarningsInr),
        source: 'video_call',
        callId: call.id,
      })
      .catch(() => undefined);
  }
  if (call.endReason === 'failed') {
    // An app ended the call because media failed.
    require('./failureEvent.service').recordServerFailure('call', 'connection', {
      refId: call.id,
      userId: call.callerId,
      stage: call.connectedAt ? 'call_dropped' : 'never_connected',
    });
  }

  if (call.connectedAt) {
    const hoursAdded = Math.max(0, Number(call.durationSeconds) || 0) / 3600;
    await Receiver.updateOne(
      {id: call.receiverId},
      {$inc: {totalCalls: 1, totalHours: hoursAdded}},
    ).catch(() => undefined);
    const updatedReceiver = await Receiver.findOne({id: call.receiverId});

    if (updatedReceiver) {
      const notificationService = require('./notification.service');
      const receiverService = require('./receiver.service');
      notificationService
        .notifyReceiverCallMilestone({
          receiverId: updatedReceiver.id,
          totalCalls: updatedReceiver.totalCalls,
        })
        .catch(() => undefined);
      receiverService
        .maybeLevelUpReceiver(updatedReceiver)
        .catch(() => undefined);
    }

    const callerService = require('./caller.service');
    await callerService
      .recordTalkTimeAndUnlockMilestones(
        call.callerId,
        call.durationSeconds || 0,
      )
      .catch(() => undefined);
  }

  emitToParticipants(call, 'call:ended');
  scheduleQueueAfterReceiverFree(call.receiverId, call);
  require('./receiverRouting.service')
    .clearReceiverBusyIfIdle(call.receiverId)
    .catch(() => undefined);
  return attachCallerBalance(call);
}

/**
 * Bills the call up to `nowMs` under the lock: applies the presence rules,
 * pauses or ends the call if a side is gone, otherwise charges the billable minutes.
 * Returns {call, endedBy} where endedBy is set when this step ended the call.
 */
async function tickLocked(call, {role = null, mediaOk = true, nowMs = Date.now()}) {
  if (call.status !== 'connected' || !call.connectedAt) {
    return {call};
  }

  const wasPaused = call.pauseStartedAt != null;
  const presence = callBilling.evaluatePresence(call, {role, nowMs, mediaOk});
  if (role) {
    call.lastHeartbeatAt = new Date(nowMs);
  }
  // Tell both sides the moment the pause starts or clears, with the same server values.
  if (!wasPaused && presence.paused) {
    emitToParticipants(call, 'call:paused');
  } else if (wasPaused && !presence.paused) {
    emitToParticipants(call, 'call:resumed');
  }
  if (presence.shouldFail) {
    // Reconnect grace expired: settle up to the moment the media dropped.
    await settleAndEndLocked(call, {endReason: 'failed', endAtMs: nowMs});
    return {call, endedBy: 'failed'};
  }

  call.durationSeconds = callBilling.billableSecondsAt(call, nowMs);
  if (call.durationSeconds >= CALL_TIME_LIMIT_SECONDS && !(await callerCanContinue(call))) {
    await settleAndEndLocked(call, {endReason: 'time_limit', endAtMs: nowMs});
    return {call, endedBy: 'time_limit'};
  }

  const caller = await Caller.findOne({id: call.callerId});
  if (!caller) {
    await call.save();
    return {call};
  }
  const before = walletSnapshot(caller);
  const settle = settleCallBilling(call, caller);
  await persistCallerWalletChange(call.callerId, before, caller);
  if (!settle.ok) {
    call.status = 'ended';
    call.endedAt = new Date(nowMs);
    call.endReason = 'insufficient_coins';
    await syncReceiverCallEarnings(call);
    await call.save();
    notifyCallerLowBalance(call.callerId, call.id);
    return {call, endedBy: 'insufficient_coins'};
  }

  await syncReceiverCallEarnings(call);
  await call.save();
  return {call};
}

async function heartbeat(auth, callId, body = {}) {
  const filter =
    auth.role === 'receiver'
      ? {id: callId, receiverId: auth.receiverId}
      : {id: callId, callerId: auth.userId};
  const owned = await Call.exists(filter);
  if (!owned) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }

  const role = auth.role === 'receiver' ? 'receiver' : 'caller';
  const mediaOk = body?.mediaOk !== false;
  const result = await withBillingLock(callId, locked =>
    tickLocked(locked, {role, mediaOk}),
  );
  if (result.busy || result.missing) {
    // Another settlement is running; it already has the latest state.
    return attachCallerBalance(await Call.findOne({id: callId}));
  }
  if (result.endedBy === 'insufficient_coins' || result.endedBy === 'failed') {
    emitToParticipants(result.call, 'call:ended', {forceEnd: true});
  }
  if (result.endedBy === 'insufficient_coins') {
    require('./receiverRouting.service')
      .clearReceiverBusyIfIdle(result.call.receiverId)
      .catch(() => undefined);
    return attachCallerBalance(result.call);
  }
  if (result.endedBy) {
    return afterCallEnded(result.call);
  }
  return attachCallerBalance(result.call);
}

/** Connected calls whose clients stopped beating: runs the presence rules for them. */
async function sweepConnectedCalls() {
  const rows = await Call.find({status: 'connected', connectedAt: {$ne: null}})
    .select('id')
    .limit(200)
    .lean();
  for (const row of rows) {
    try {
      const result = await withBillingLock(row.id, locked =>
        tickLocked(locked, {role: null}),
      );
      if (result.endedBy === 'insufficient_coins' || result.endedBy === 'failed') {
        emitToParticipants(result.call, 'call:ended', {forceEnd: true});
      }
      if (result.endedBy && result.endedBy !== 'insufficient_coins') {
        await afterCallEnded(result.call);
      }
    } catch (err) {
      console.error('[call.sweep]', err?.message || err);
    }
  }
}

setInterval(() => {
  sweepConnectedCalls().catch(err =>
    console.error('[call.sweep]', err?.message || err),
  );
}, PRESENCE_SWEEP_MS).unref?.();

async function getCall(auth, callId) {
  const call = await Call.findOne({id: callId});
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }
  const isParticipant =
    (auth.role === 'caller' && call.callerId === auth.userId) ||
    (auth.role === 'receiver' && call.receiverId === auth.receiverId);
  if (!isParticipant) {
    const err = new Error('Forbidden.');
    err.statusCode = 403;
    throw err;
  }
  return attachCallerBalance(call);
}

async function listHistory(auth, {limit = 50} = {}) {
  const filter =
    auth.role === 'receiver'
      ? {receiverId: auth.receiverId}
      : {callerId: auth.userId};
  const rows = await Call.find(filter)
    .sort({createdAt: -1})
    .limit(Math.min(100, Math.max(1, Number(limit) || 50)))
    .lean();
  const calls = await Promise.all(
    rows.map(row => publicCallHydrated(row, {includeProvider: false})),
  );
  return {calls};
}

async function getActive(auth) {
  const call = await findActiveForUser(auth);
  return call ? attachCallerBalance(call) : null;
}

async function listGiftCatalog() {
  const gifts = await giftService.listActiveGifts();
  return {
    categories: GIFT_CATEGORIES,
    gifts,
  };
}

async function replayGift(transaction) {
  const call = await Call.findOne({id: transaction.callId});
  const payload = call ? await attachCallerBalance(call) : null;
  return {
    call: payload,
    gift: (call?.gifts || []).find(g => g.transactionId === transaction.id) || null,
    transaction: giftService.toTransactionItem(transaction),
    replayed: true,
  };
}

/**
 * Send one gift line (gift × quantity) during a connected call.
 * body: {giftId, quantity?, idempotencyKey?}
 * A repeated idempotencyKey from the same caller returns the original send and charges nothing.
 */
async function sendGift(auth, callId, body = {}) {
  if (auth.role !== 'caller') {
    const err = new Error('Only callers can send gifts.');
    err.statusCode = 403;
    throw err;
  }

  const quantity = giftService.normalizeQuantity(body.quantity);
  const idempotencyKey = body.idempotencyKey
    ? String(body.idempotencyKey).trim().slice(0, 100)
    : null;

  if (idempotencyKey) {
    const existing = await GiftTransaction.findOne({
      callerId: auth.userId,
      idempotencyKey,
    }).lean();
    if (existing) return replayGift(existing);
  }

  const gift = await giftService.findActiveGift(body.giftId);
  if (!gift) {
    const err = new Error('Gift not found.');
    err.statusCode = 404;
    throw err;
  }

  const call = await Call.findOne({id: callId, callerId: auth.userId});
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }
  if (call.status !== 'connected') {
    const err = new Error('Gifts can only be sent during an active call.');
    err.statusCode = 400;
    throw err;
  }

  const receiver = await Receiver.findOne({id: call.receiverId})
    .select('id agentId')
    .lean();
  if (!receiver) {
    const err = new Error('Receiver not found.');
    err.statusCode = 404;
    throw err;
  }

  // A caller still in the free talk window must recharge before their first gift.
  const giftCaller = await Caller.findOne({id: auth.userId})
    .select('welcomeTalkMinutes lifetimeRechargedCoins')
    .lean();
  if (
    (Number(giftCaller?.welcomeTalkMinutes) || 0) > 0 &&
    !(Number(giftCaller?.lifetimeRechargedCoins) > 0)
  ) {
    const err = new Error(FIRST_GIFT_RECHARGE_MESSAGE);
    err.statusCode = 402;
    err.code = 'first_gift_recharge_required';
    throw err;
  }

  const cost = gift.coins * quantity;
  const charge = await giftService.debitCaller(auth.userId, cost);

  let transaction;
  try {
    transaction = await giftService.buildTransaction({
      callId: call.id,
      callerId: auth.userId,
      receiver,
      gift,
      quantity,
      idempotencyKey,
      charge,
    });
    await GiftTransaction.create(transaction);
  } catch (err) {
    await giftService.refundCaller(auth.userId, charge);
    if (err?.code === 11000 && idempotencyKey) {
      const existing = await GiftTransaction.findOne({
        callerId: auth.userId,
        idempotencyKey,
      }).lean();
      if (existing) return replayGift(existing);
    }
    throw err;
  }

  const giftRow = {
    id: transaction.id,
    giftId: gift.id,
    name: gift.name,
    emoji: gift.emoji,
    category: gift.category,
    coins: transaction.totalCoins,
    quantity,
    unitCoins: gift.coins,
    transactionId: transaction.id,
    sentAt: new Date(),
  };
  await Call.updateOne(
    {id: call.id},
    {
      $push: {gifts: giftRow},
      $inc: {
        giftsCoinsCharged: transaction.totalCoins,
        receiverGiftCoinsCredited: transaction.receiverCoins,
        promoCoinsUsed: charge.fromPromo || 0,
        rewardCoinsUsed: charge.fromReward,
        walletCoinsUsed: charge.fromWallet,
      },
    },
  );

  let shares = null;
  let creditStatus = 'credited';
  try {
    shares = await giftService.creditShares(transaction, receiver.agentId || null);
    if (shares.receiverInr > 0) {
      await Call.updateOne(
        {id: call.id},
        {$inc: {receiverEarningsInr: shares.receiverInr}},
      );
    }
  } catch (err) {
    creditStatus = 'failed';
    console.error('[gift.credit]', transaction.id, err.message || err);
  }
  await GiftTransaction.updateOne(
    {id: transaction.id},
    {
      $set: {
        creditStatus,
        adminInr: shares?.adminInr || 0,
        receiverInr: shares?.receiverInr || 0,
        agentInr: shares?.agentInr || 0,
      },
    },
  );

  const caller = await Caller.findOne({id: auth.userId}).select('name').lean();
  const mediaUrl = await giftService.resolveMediaUrl(gift);
  const notificationService = require('./notification.service');
  notificationService
    .notifyReceiverGift({
      receiverId: call.receiverId,
      giftName: gift.name,
      emoji: gift.emoji,
      quantity,
      amountInr: shares?.receiverInr || 0,
      coins: transaction.receiverCoins,
      callId: call.id,
      callerName: caller?.name || 'A caller',
    })
    .catch(() => undefined);

  const payload = await attachCallerBalance(await Call.findOne({id: call.id}));
  const savedGift = {...giftRow, mediaUrl};
  // Caller sees the full price; the receiver sees only their own share.
  emitToParticipants(
    call,
    'call:gift',
    {gift: savedGift, call: payload},
    {
      gift: {
        ...savedGift,
        coins: transaction.receiverCoins,
        receiverInr: shares?.receiverInr || 0,
      },
    },
  );

  return {
    call: payload,
    gift: savedGift,
    transaction: giftService.toTransactionItem({
      ...transaction,
      creditStatus,
      adminInr: shares?.adminInr || 0,
      receiverInr: shares?.receiverInr || 0,
      agentInr: shares?.agentInr || 0,
    }),
  };
}

async function submitIdentityFeedback(auth, callId, body = {}) {
  if (auth.role !== 'caller') {
    const err = new Error('Only callers can submit identity feedback.');
    err.statusCode = 403;
    throw err;
  }
  const call = await Call.findOne({id: callId, callerId: auth.userId});
  if (!call) {
    const err = new Error('Call not found.');
    err.statusCode = 404;
    throw err;
  }
  if (call.status !== 'ended') {
    const err = new Error('Feedback is only allowed after the call ends.');
    err.statusCode = 409;
    throw err;
  }
  if (Number(call.durationSeconds || 0) < 30) {
    const err = new Error('Feedback requires at least 30 seconds of call time.');
    err.statusCode = 400;
    throw err;
  }

  const skipped = Boolean(body.skipped);
  const matched = skipped ? null : Boolean(body.matched);
  const reasons = Array.isArray(body.reasons)
    ? body.reasons.map(item => String(item)).filter(Boolean).slice(0, 8)
    : [];
  const otherText = String(body.otherText || '').trim().slice(0, 500);

  call.identityFeedback = {
    matched,
    reasons: matched === false ? reasons : [],
    otherText: matched === false ? otherText : '',
    skipped,
    submittedAt: new Date(),
  };
  call.markModified('identityFeedback');
  await call.save();

  if (matched === false) {
    try {
      const adminCompliance = require('./adminCompliance.service');
      await adminCompliance.createIdentityMismatchReport(call, {
        reasons,
        otherText,
      });
    } catch (err) {
      console.error('[call.identityMismatchReport]', err.message || err);
    }
  }

  return publicCallHydrated(call);
}

module.exports = {
  startCall,
  startRandomCall,
  createCallbackCall,
  acceptCall,
  rejectCall,
  endCall,
  heartbeat,
  settleCallBilling,
  getCall,
  listHistory,
  getActive,
  publicCall,
  markMissed,
  listGiftCatalog,
  sendGift,
  submitIdentityFeedback,
  sweepStaleActiveCalls,
  releaseReceiverForOnline,
  getBusyReceiverIds,
};
