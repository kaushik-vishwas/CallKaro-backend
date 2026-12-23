/**
 * Daily connection push notifications.
 *
 * Each eligible caller gets `dailyCount` pushes per IST day. Every push features
 * a different receiver profile, chosen when the day is planned, and is spread
 * across the delivery window. A tick runs every minute and:
 *   1. plans the day for callers who have a device and no plan yet,
 *   2. sends deliveries that are due (Expo push API),
 *   3. checks Expo receipts so failed devices are deactivated,
 *   4. credits profile visits, chats and calls to the notification that led to them.
 */
const crypto = require('crypto');
const {config} = require('../config');
const Caller = require('../models/Caller');
const Receiver = require('../models/Receiver');
const PushDeviceToken = require('../models/PushDeviceToken');
const PushSettings = require('../models/PushSettings');
const PushDelivery = require('../models/PushDelivery');
const Call = require('../models/Call');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const ChatBlock = require('../models/ChatBlock');
const Follow = require('../models/Follow');
const ReceiverOnlineSession = require('../models/ReceiverOnlineSession');
const CallerPushQueue = require('../models/CallerPushQueue');

const IST = 'Asia/Kolkata';
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const TOKEN_PATTERN = /^Expo(nent)?PushToken\[[^\]]+\]$/;
const BATCH = 500;

const DEFAULT_TEMPLATES = [
  'Someone viewed your profile and is interested in chatting with you!',
  'A new connection is waiting for you. Check out this profile!',
  'Someone would love to connect with you. Don\'t miss out!',
  'Your next interesting conversation could start here!',
  'Someone is available to connect with you. Say hello!',
].map((body, index) => ({id: `t${index + 1}`, title: 'Callkaro', body}));

function httpError(message, status) {
  return Object.assign(new Error(message), {statusCode: status, status});
}

/** YYYY-MM-DD for an instant in India Standard Time. */
function istDayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: IST,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Instant for `hour` o'clock IST on the given IST day (hour may be 24). */
function istAt(dayKey, hour) {
  return new Date(`${dayKey}T00:00:00+05:30`).getTime() + hour * HOUR_MS;
}

function shuffle(list) {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  let doc = await PushSettings.findOne({key: 'default'}).lean();
  if (!doc) {
    try {
      doc = (
        await PushSettings.create({
          key: 'default',
          templates: DEFAULT_TEMPLATES,
        })
      ).toObject();
    } catch (err) {
      if (err?.code !== 11000) throw err;
      doc = await PushSettings.findOne({key: 'default'}).lean();
    }
  }
  return doc;
}

function toSettingsView(settings) {
  return {
    enabled: settings.enabled,
    dailyCount: settings.dailyCount,
    windowStartHour: settings.windowStartHour,
    windowEndHour: settings.windowEndHour,
    selectionMode: settings.selectionMode,
    prioritizeOnline: settings.prioritizeOnline,
    requirePhoto: settings.requirePhoto,
    attributionWindowHours: settings.attributionWindowHours,
    templates: (settings.templates || []).map(t => ({id: t.id, title: t.title, body: t.body})),
  };
}

function intInRange(value, label, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw httpError(`${label} must be a whole number between ${min} and ${max}.`, 400);
  }
  return num;
}

function boolValue(value, label) {
  if (typeof value !== 'boolean') throw httpError(`${label} must be true or false.`, 400);
  return value;
}

function parseTemplates(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 10) {
    throw httpError('Provide between 1 and 10 message templates.', 400);
  }
  return list.map((row, index) => {
    const title = String(row?.title ?? '').trim();
    const body = String(row?.body ?? '').trim();
    if (!title || title.length > 60) {
      throw httpError(`Template ${index + 1}: title must be 1–60 characters.`, 400);
    }
    if (!body || body.length > 200) {
      throw httpError(`Template ${index + 1}: message must be 1–200 characters.`, 400);
    }
    return {id: String(row?.id || `t${index + 1}-${crypto.randomUUID().slice(0, 6)}`), title, body};
  });
}

/** Admin update. Turning the campaign off cancels deliveries that are not sent yet. */
async function updateSettings(payload = {}) {
  const current = await getSettings();
  const update = {};
  if (payload.enabled !== undefined) update.enabled = boolValue(payload.enabled, 'Enabled');
  if (payload.dailyCount !== undefined) update.dailyCount = intInRange(payload.dailyCount, 'Notifications per day', 1, 10);
  if (payload.windowStartHour !== undefined) update.windowStartHour = intInRange(payload.windowStartHour, 'Window start hour', 0, 23);
  if (payload.windowEndHour !== undefined) update.windowEndHour = intInRange(payload.windowEndHour, 'Window end hour', 1, 24);
  if (payload.attributionWindowHours !== undefined) {
    update.attributionWindowHours = intInRange(payload.attributionWindowHours, 'Attribution window', 1, 48);
  }
  if (payload.selectionMode !== undefined) {
    if (!['random', 'ranked'].includes(payload.selectionMode)) {
      throw httpError('Selection mode must be random or ranked.', 400);
    }
    update.selectionMode = payload.selectionMode;
  }
  if (payload.prioritizeOnline !== undefined) update.prioritizeOnline = boolValue(payload.prioritizeOnline, 'Prioritise online');
  if (payload.requirePhoto !== undefined) update.requirePhoto = boolValue(payload.requirePhoto, 'Require photo');
  if (payload.templates !== undefined) update.templates = parseTemplates(payload.templates);

  const startHour = update.windowStartHour ?? current.windowStartHour;
  const endHour = update.windowEndHour ?? current.windowEndHour;
  if (endHour <= startHour) {
    throw httpError('Window end must be later than window start.', 400);
  }

  const settings = await PushSettings.findOneAndUpdate(
    {key: 'default'},
    {$set: update},
    {returnDocument: 'after', upsert: true, setDefaultsOnInsert: true},
  ).lean();

  if (current.enabled && update.enabled === false) {
    await PushDelivery.updateMany(
      {status: 'scheduled'},
      {$set: {status: 'skipped', skipReason: 'campaign_disabled'}},
    );
  }
  return toSettingsView(settings);
}

// ---------------------------------------------------------------------------
// Devices and caller preference
// ---------------------------------------------------------------------------

async function registerDevice(callerId, {token, platform} = {}) {
  const value = String(token || '').trim();
  if (!TOKEN_PATTERN.test(value)) {
    throw httpError('Invalid push token.', 400);
  }
  const safePlatform = ['android', 'ios'].includes(platform) ? platform : 'unknown';
  const row = await PushDeviceToken.findOneAndUpdate(
    {token: value},
    {
      $set: {ownerType: "caller", callerId, platform: safePlatform, active: true, lastSeenAt: new Date(), failureCount: 0, lastError: ''},
      $unset: {receiverId: ""},
      $setOnInsert: {id: crypto.randomUUID()},
    },
    {returnDocument: 'after', upsert: true, setDefaultsOnInsert: true},
  ).lean();
  return {deviceId: row.id, active: row.active};
}

async function registerReceiverDevice(receiverId, {token, platform, nativeCallAlerts} = {}) {
  const value = String(token || "").trim();
  if (!TOKEN_PATTERN.test(value)) {
    throw httpError("Invalid push token.", 400);
  }
  const safePlatform = ["android", "ios"].includes(platform) ? platform : "unknown";
  const row = await PushDeviceToken.findOneAndUpdate(
    {token: value},
    {
      $set: {ownerType: "receiver", receiverId, platform: safePlatform, active: true, nativeCallAlerts: nativeCallAlerts === true, lastSeenAt: new Date(), failureCount: 0, lastError: ""},
      $unset: {callerId: ""},
      $setOnInsert: {id: crypto.randomUUID()},
    },
    {returnDocument: "after", upsert: true, setDefaultsOnInsert: true},
  ).lean();
  return {deviceId: row.id, active: row.active};
}

async function unregisterReceiverDevice(receiverId, token) {
  const value = String(token || "").trim();
  if (!value) throw httpError("Token is required.", 400);
  const result = await PushDeviceToken.updateOne({receiverId, token: value}, {$set: {active: false}});
  return {removed: result.modifiedCount > 0};
}

async function unregisterDevice(callerId, token) {
  const value = String(token || '').trim();
  if (!value) throw httpError('Token is required.', 400);
  const result = await PushDeviceToken.updateOne({callerId, token: value}, {$set: {active: false}});
  return {removed: result.modifiedCount > 0};
}

function callerNotificationPreferences(caller) {
  const prefs = caller?.notificationPreferences || {};
  return Object.fromEntries(PREFERENCE_KEYS.map(key => [key, prefs[key] !== false]));
}

async function getCallerPreference(callerId) {
  const caller = await Caller.findOne({id: callerId})
    .select('pushNotificationsEnabled notificationPreferences')
    .lean();
  return {
    pushNotificationsEnabled: caller?.pushNotificationsEnabled !== false,
    notificationPreferences: callerNotificationPreferences(caller),
  };
}

/** Accepts {enabled?, notificationPreferences?: {followedOnline?, chatMessages?, ...}}. Returns the full preference view. */
async function setCallerPreference(callerId, payload = {}) {
  const $set = {};
  if (payload.enabled !== undefined) {
    $set.pushNotificationsEnabled = boolValue(payload.enabled, 'Enabled');
  }
  if (payload.notificationPreferences !== undefined) {
    const input = payload.notificationPreferences || {};
    for (const key of PREFERENCE_KEYS) {
      if (input[key] !== undefined) {
        $set[`notificationPreferences.${key}`] = boolValue(input[key], key);
      }
    }
  }
  if (!Object.keys($set).length) {
    throw httpError('Nothing to update.', 400);
  }
  await Caller.updateOne({id: callerId}, {$set});
  return getCallerPreference(callerId);
}

// ---------------------------------------------------------------------------
// Candidate receivers
// ---------------------------------------------------------------------------

/** Receivers who can be featured, with presence tier and leaderboard score. */
async function buildCandidatePool(settings) {
  const {getConnectedReceiverIds} = require('../realtime/io');
  const {scoreOf} = require('./leaderboard.service');
  const callService = require('./call.service');

  const receivers = await Receiver.find({status: 'active', blockedAt: null})
    .select('id photos proxyProfile isOnline level totalCalls totalHours onlineMinutes peakOnlineMinutes answeredCalls missedCalls')
    .sort({updatedAt: -1})
    .limit(2000)
    .lean();

  const eligible = receivers.filter(receiver => {
    if (!settings.requirePhoto) return true;
    const proxy = receiver.proxyProfile || {};
    const proxyPhotos = (proxy.enabled && Array.isArray(proxy.photos) ? proxy.photos : []).filter(Boolean);
    const realPhotos = (Array.isArray(receiver.photos) ? receiver.photos : []).filter(Boolean);
    return proxyPhotos.length > 0 || realPhotos.length > 0;
  });
  if (!eligible.length) return [];

  const connected = getConnectedReceiverIds();
  const busy = await callService.getBusyReceiverIds(eligible.map(r => r.id));

  return eligible.map(receiver => {
    let tier = 2; // offline
    if (busy.has(receiver.id)) tier = 1;
    else if (receiver.isOnline && connected.has(receiver.id)) tier = 0;
    return {receiverId: receiver.id, tier, score: scoreOf(receiver)};
  });
}

/** Orders the pool for one caller: availability tier first, then mode order. */
function rankPool(pool, settings) {
  const randomised = shuffle(pool);
  const ordered = settings.selectionMode === 'ranked'
    ? randomised.sort((a, b) => b.score - a.score)
    : randomised;
  if (settings.prioritizeOnline) {
    return ordered.sort((a, b) => a.tier - b.tier); // stable: keeps mode order within a tier
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** Spreads `count` times across [from, to), one per equal bucket, with jitter. */
function spreadTimes(from, to, count) {
  const bucket = (to - from) / count;
  return Array.from({length: count}, (_, index) => {
    const jitter = Math.random() * bucket * 0.9;
    return new Date(Math.round(from + index * bucket + jitter));
  });
}

async function eligibleCallerIds() {
  const tokenOwners = await PushDeviceToken.distinct('callerId', {active: true, ownerType: 'caller'});
  if (!tokenOwners.length) return [];
  const callers = await Caller.find({
    id: {$in: tokenOwners},
    isBlocked: {$ne: true},
    isSuspended: {$ne: true},
    pushNotificationsEnabled: {$ne: false},
  })
    .select('id')
    .lean();
  return callers.map(c => c.id);
}

/** Creates today's deliveries for callers who do not have a plan yet. */
async function planToday(now, settings) {
  const dayKey = istDayKey(now);
  const windowStart = istAt(dayKey, settings.windowStartHour);
  const windowEnd = istAt(dayKey, settings.windowEndHour);
  if (now.getTime() >= windowEnd) return 0;

  const from = Math.max(windowStart, now.getTime() + MIN_MS);
  const planned = new Set(await PushDelivery.distinct('callerId', {dayKey}));
  const callers = (await eligibleCallerIds()).filter(id => !planned.has(id));
  if (!callers.length) return 0;

  const pool = await buildCandidatePool(settings);
  if (!pool.length) return 0;

  const blocks = await ChatBlock.find({blockerRole: 'caller', blockerId: {$in: callers}})
    .select('blockerId blockedId')
    .lean();
  const blockedBy = new Map();
  for (const row of blocks) {
    if (!blockedBy.has(row.blockerId)) blockedBy.set(row.blockerId, new Set());
    blockedBy.get(row.blockerId).add(row.blockedId);
  }

  const templates = settings.templates?.length ? settings.templates : DEFAULT_TEMPLATES;
  const rows = [];
  for (const callerId of callers) {
    const blocked = blockedBy.get(callerId) || new Set();
    const picks = rankPool(pool.filter(p => !blocked.has(p.receiverId)), settings)
      .slice(0, settings.dailyCount);
    if (!picks.length) continue;
    const times = spreadTimes(from, windowEnd, picks.length);
    picks.forEach((pick, index) => {
      const template = templates[index % templates.length];
      rows.push({
        id: crypto.randomUUID(),
        callerId,
        dayKey,
        slot: index + 1,
        receiverId: pick.receiverId,
        templateId: template.id,
        title: template.title,
        body: template.body,
        scheduledAt: times[index],
        status: 'scheduled',
      });
    });
  }

  for (let i = 0; i < rows.length; i += BATCH) {
    await PushDelivery.insertMany(rows.slice(i, i + BATCH), {ordered: false});
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// Dispatch (Expo push API)
// ---------------------------------------------------------------------------

function expoHeaders() {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (process.env.EXPO_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  }
  return headers;
}

async function expoPost(url, body) {
  const res = await fetch(url, {method: 'POST', headers: expoHeaders(), body: JSON.stringify(body)});
  if (!res.ok) {
    throw new Error(`Expo push API responded ${res.status}`);
  }
  const json = await res.json();
  return json.data;
}

/**
 * Sends a one-off push to every active device of a receiver (Expo → FCM).
 * Tokens Expo reports as unregistered are deactivated.
 */
async function sendToDeviceRows(rows, {title, body, data = {}} = {}) {
  if (!rows.length) {
    return {sent: 0, reason: 'no_devices'};
  }
  const messages = rows.map(row => ({
    to: row.token,
    title: String(title || 'Callkaro'),
    body: String(body || ''),
    data,
    sound: 'default',
    priority: 'high',
  }));
  let sent = 0;
  for (let i = 0; i < messages.length; i += BATCH) {
    const tickets = await expoPost(EXPO_SEND_URL, messages.slice(i, i + BATCH));
    tickets.forEach((ticket, offset) => {
      const token = rows[i + offset].token;
      if (ticket.status === 'ok') {
        sent += 1;
        return;
      }
      const reason = ticket.details?.error || ticket.message || 'send_error';
      PushDeviceToken.updateOne(
        {token},
        reason === 'DeviceNotRegistered'
          ? {$set: {active: false, lastError: reason}}
          : {$inc: {failureCount: 1}, $set: {lastError: reason}},
      ).catch(() => undefined);
    });
  }
  return {sent};
}

/** Push to every active device of a receiver. */
async function sendReceiverPush(receiverId, payload = {}) {
  const rows = await PushDeviceToken.find({
    ownerType: 'receiver',
    receiverId: String(receiverId),
    active: true,
  }).lean();
  return sendToDeviceRows(rows, payload);
}

/** Push to every active device of a caller (admin notices, etc.). */
async function sendCallerPush(callerId, payload = {}) {
  const rows = await PushDeviceToken.find({
    ownerType: 'caller',
    callerId: String(callerId),
    active: true,
  }).lean();
  return sendToDeviceRows(rows, payload);
}

async function dispatchDue(now) {
  const due = await PushDelivery.find({status: 'scheduled', scheduledAt: {$lte: now}})
    .sort({scheduledAt: 1})
    .limit(BATCH)
    .lean();
  if (!due.length) return 0;

  // Claim each delivery so overlapping ticks never send it twice.
  const claimed = [];
  for (const delivery of due) {
    const result = await PushDelivery.updateOne(
      {id: delivery.id, status: 'scheduled'},
      {$set: {status: 'sending'}},
    );
    if (result.modifiedCount) claimed.push(delivery);
  }
  if (!claimed.length) return 0;

  const callerIds = [...new Set(claimed.map(d => d.callerId))];
  const [callers, tokens] = await Promise.all([
    Caller.find({id: {$in: callerIds}}).select('id isBlocked isSuspended pushNotificationsEnabled').lean(),
    PushDeviceToken.find({callerId: {$in: callerIds}, active: true}).lean(),
  ]);
  const callerById = new Map(callers.map(c => [c.id, c]));
  const tokensByCaller = new Map();
  for (const row of tokens) {
    if (!tokensByCaller.has(row.callerId)) tokensByCaller.set(row.callerId, []);
    tokensByCaller.get(row.callerId).push(row);
  }

  const outcomes = new Map(); // deliveryId → {tickets, error, skipReason}
  const messages = [];
  const owners = [];
  for (const delivery of claimed) {
    const caller = callerById.get(delivery.callerId);
    if (!caller || caller.isBlocked || caller.isSuspended || caller.pushNotificationsEnabled === false) {
      outcomes.set(delivery.id, {tickets: [], skipReason: 'caller_opted_out_or_inactive'});
      continue;
    }
    const devices = tokensByCaller.get(delivery.callerId) || [];
    if (!devices.length) {
      outcomes.set(delivery.id, {tickets: [], skipReason: 'no_active_device'});
      continue;
    }
    outcomes.set(delivery.id, {tickets: [], skipReason: ''});
    for (const device of devices) {
      messages.push({
        to: device.token,
        title: delivery.title,
        body: delivery.body,
        sound: 'default',
        channelId: 'daily-connect',
        priority: 'high',
        data: {
          type: 'daily_connect',
          deliveryId: delivery.id,
          receiverId: delivery.receiverId,
          url: `caller://receiver/${delivery.receiverId}`,
        },
      });
      owners.push({deliveryId: delivery.id, token: device.token, deviceId: device.id});
    }
  }

  let networkError = '';
  for (let i = 0; i < messages.length; i += 100) {
    try {
      const tickets = await expoPost(EXPO_SEND_URL, messages.slice(i, i + 100));
      tickets.forEach((ticket, offset) => {
        const owner = owners[i + offset];
        const outcome = outcomes.get(owner.deliveryId);
        if (ticket.status === 'ok') {
          outcome.tickets.push({ticketId: ticket.id, token: owner.token});
        } else {
          const reason = ticket.details?.error || ticket.message || 'send_error';
          if (reason === 'DeviceNotRegistered') {
            PushDeviceToken.updateOne({token: owner.token}, {$set: {active: false, lastError: reason}}).catch(() => undefined);
          } else {
            PushDeviceToken.updateOne({token: owner.token}, {$inc: {failureCount: 1}, $set: {lastError: reason}}).catch(() => undefined);
          }
          outcome.error = reason;
        }
      });
    } catch (err) {
      networkError = err.message || 'network_error';
      console.error('[pushNotifications.send]', networkError);
    }
  }

  const ops = claimed.map(delivery => {
    const outcome = outcomes.get(delivery.id);
    if (outcome.tickets.length) {
      return {updateOne: {filter: {id: delivery.id}, update: {$set: {status: 'sent', sentAt: now, tickets: outcome.tickets, receiptStatus: 'pending'}}}};
    }
    if (outcome.skipReason) {
      return {updateOne: {filter: {id: delivery.id}, update: {$set: {status: 'skipped', skipReason: outcome.skipReason}}}};
    }
    return {updateOne: {filter: {id: delivery.id}, update: {$set: {status: 'failed', skipReason: networkError || outcome.error || 'send_failed'}}}};
  });
  await PushDelivery.bulkWrite(ops, {ordered: false});
  return claimed.length;
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

async function checkReceipts(now) {
  const rows = await PushDelivery.find({
    status: 'sent',
    receiptStatus: 'pending',
    sentAt: {$lte: new Date(now.getTime() - 2 * MIN_MS), $gte: new Date(now.getTime() - 24 * HOUR_MS)},
  })
    .limit(1000)
    .lean();
  if (!rows.length) return 0;

  const ticketOwner = new Map();
  for (const row of rows) {
    for (const ticket of row.tickets || []) {
      ticketOwner.set(ticket.ticketId, {deliveryId: row.id, token: ticket.token});
    }
  }
  const ticketIds = [...ticketOwner.keys()];
  const results = new Map(); // deliveryId → {ok, errors}
  for (let i = 0; i < ticketIds.length; i += 300) {
    let receipts;
    try {
      receipts = await expoPost(EXPO_RECEIPTS_URL, {ids: ticketIds.slice(i, i + 300)});
    } catch (err) {
      console.error('[pushNotifications.receipts]', err.message);
      break;
    }
    for (const [ticketId, receipt] of Object.entries(receipts || {})) {
      const owner = ticketOwner.get(ticketId);
      if (!owner) continue;
      const entry = results.get(owner.deliveryId) || {ok: 0, errors: []};
      if (receipt.status === 'ok') {
        entry.ok += 1;
      } else {
        const reason = receipt.details?.error || receipt.message || 'receipt_error';
        entry.errors.push(reason);
        if (reason === 'DeviceNotRegistered') {
          await PushDeviceToken.updateOne({token: owner.token}, {$set: {active: false, lastError: reason}});
        }
      }
      results.set(owner.deliveryId, entry);
    }
  }

  const ops = [];
  for (const row of rows) {
    const entry = results.get(row.id);
    if (entry) {
      if (entry.ok > 0) {
        ops.push({updateOne: {filter: {id: row.id}, update: {$set: {receiptStatus: 'ok', deliveredAt: now}}}});
      } else if (entry.errors.length) {
        ops.push({updateOne: {filter: {id: row.id}, update: {$set: {receiptStatus: 'error', receiptError: entry.errors[0]}}}});
      }
    } else if (row.sentAt && now.getTime() - new Date(row.sentAt).getTime() > 2 * HOUR_MS) {
      // No receipt after a while: stop waiting for it.
      ops.push({updateOne: {filter: {id: row.id}, update: {$set: {receiptStatus: 'error', receiptError: 'no_receipt'}}}});
    }
  }
  if (ops.length) await PushDelivery.bulkWrite(ops, {ordered: false});
  return ops.length;
}

// ---------------------------------------------------------------------------
// Engagement and attribution
// ---------------------------------------------------------------------------

/** Records a profile visit against the latest notification that featured this receiver. */
async function markProfileVisit(callerId, receiverId, now = new Date()) {
  const settings = await getSettings();
  const since = new Date(now.getTime() - settings.attributionWindowHours * HOUR_MS);
  await PushDelivery.findOneAndUpdate(
    {callerId, receiverId, status: 'sent', finalized: false, profileVisitedAt: null, sentAt: {$gte: since, $lte: now}},
    {$set: {profileVisitedAt: now}},
    {sort: {sentAt: -1}},
  );
}

/** Records that the caller tapped a notification and opened the receiver's profile. */
async function recordClick(callerId, deliveryId, now = new Date()) {
  const row = await PushDelivery.findOneAndUpdate(
    {id: deliveryId, callerId, clickedAt: null},
    {$set: {clickedAt: now}},
    {returnDocument: 'after'},
  ).lean();
  if (row) return {receiverId: row.receiverId};
  const existing = await PushDelivery.findOne({id: deliveryId, callerId}).select('receiverId').lean();
  if (!existing) throw httpError('Notification not found.', 404);
  return {receiverId: existing.receiverId};
}

/** Credits chats and calls started by the caller within the attribution window. */
async function attributeEngagement(now, settings) {
  const windowMs = settings.attributionWindowHours * HOUR_MS;
  const rows = await PushDelivery.find({status: 'sent', finalized: false, sentAt: {$ne: null}})
    .limit(2000)
    .lean();
  if (!rows.length) return 0;

  const callerIds = [...new Set(rows.map(r => r.callerId))];
  const receiverIds = [...new Set(rows.map(r => r.receiverId))];
  const sentTimes = rows.map(r => new Date(r.sentAt).getTime());
  const minFrom = new Date(Math.min(...sentTimes));
  const maxTo = new Date(Math.max(...sentTimes) + windowMs);

  const [calls, conversations] = await Promise.all([
    Call.find({callerId: {$in: callerIds}, receiverId: {$in: receiverIds}, startedAt: {$gte: minFrom, $lte: maxTo}})
      .select('callerId receiverId startedAt')
      .lean(),
    Conversation.find({callerId: {$in: callerIds}, receiverId: {$in: receiverIds}})
      .select('id callerId receiverId')
      .lean(),
  ]);
  const pairByConversation = new Map(conversations.map(c => [c.id, `${c.callerId}|${c.receiverId}`]));
  const messages = conversations.length
    ? await Message.find({
        conversationId: {$in: conversations.map(c => c.id)},
        senderId: {$in: callerIds},
        createdAt: {$gte: minFrom, $lte: maxTo},
      })
        .select('conversationId createdAt')
        .lean()
    : [];

  const events = new Map(); // "callerId|receiverId" → [{type, at}]
  const push = (key, event) => {
    if (!events.has(key)) events.set(key, []);
    events.get(key).push(event);
  };
  for (const call of calls) {
    push(`${call.callerId}|${call.receiverId}`, {type: 'call', at: new Date(call.startedAt).getTime()});
  }
  for (const message of messages) {
    const key = pairByConversation.get(message.conversationId);
    if (key) push(key, {type: 'chat', at: new Date(message.createdAt).getTime()});
  }

  const ops = [];
  for (const row of rows) {
    const sentAt = new Date(row.sentAt).getTime();
    const end = sentAt + windowMs;
    const finalized = now.getTime() >= end;
    const update = {};
    if (!row.interactionType) {
      const hit = (events.get(`${row.callerId}|${row.receiverId}`) || [])
        .filter(e => e.at >= sentAt && e.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (hit) {
        update.interactionType = hit.type;
        update.interactedAt = new Date(hit.at);
      }
    }
    if (finalized) update.finalized = true;
    if (Object.keys(update).length) {
      ops.push({updateOne: {filter: {id: row.id}, update: {$set: update}}});
    }
  }
  if (ops.length) await PushDelivery.bulkWrite(ops, {ordered: false});
  return ops.length;
}

// ---------------------------------------------------------------------------
// Caller event pushes
// ---------------------------------------------------------------------------
// Account and activity events for callers (followed receiver online, chat,
// missed call, wallet, VIP, offers). Events are queued in CallerPushQueue and
// sent by dispatchCallerEvents, which applies the rules at send time: the
// caller's preferences, quiet hours, active-app and active-call checks,
// blocks, cooldowns and the weekly promotion cap.

const ONLINE_STABLE_MS = 2 * MIN_MS;
const ONLINE_COOLDOWN_MS = 30 * MIN_MS;
const CHAT_GROUP_DELAY_MS = 20 * 1000;
const PROMO_WEEKLY_CAP = 3;
const PROMO_DEFER_MS = 10 * MIN_MS;
const PROMO_MAX_DEFERRALS = 6;
const QUEUE_RETRY_MS = 2 * MIN_MS;
const QUEUE_MAX_ATTEMPTS = 3;
const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 8;
const CALLER_CHANNEL_ID = 'caller-updates';
const ACTIVE_CALL_STATUSES = ['ringing', 'accepted', 'connected'];
const PREFERENCE_KEYS = ['followedOnline', 'chatMessages', 'missedCalls', 'walletRecharge', 'vipSubscription', 'promotions'];

/** Which caller events are pushed: category, whether they bypass quiet hours, and the preference switch. */
const CALLER_EVENT_RULES = {
  receiver_online: {category: 'followed_online', urgent: false, pref: 'followedOnline'},
  new_message: {category: 'chat', urgent: false, pref: 'chatMessages'},
  missed_call: {category: 'missed_calls', urgent: false, pref: 'missedCalls'},
  recharge_success: {category: 'wallet', urgent: true, pref: 'walletRecharge'},
  recharge_failed: {category: 'wallet', urgent: true, pref: 'walletRecharge'},
  out_of_coins: {category: 'wallet', urgent: true, pref: 'walletRecharge'},
  vip_success: {category: 'vip', urgent: true, pref: 'vipSubscription'},
  vip_failed: {category: 'vip', urgent: true, pref: 'vipSubscription'},
  vip_expiring: {category: 'vip', urgent: false, pref: 'vipSubscription'},
  vip_expired: {category: 'vip', urgent: false, pref: 'vipSubscription'},
  level_up: {category: 'milestones', urgent: false, pref: 'levelUpdates'},
  offer: {category: 'promotions', urgent: false, pref: 'promotions'},
};

function callerEventRule(type) {
  return CALLER_EVENT_RULES[type] || null;
}

/** True when a caller notification type is also sent as a device push. */
function isCallerEventType(type) {
  return Boolean(callerEventRule(type));
}

function istHour(date) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {timeZone: IST, hour: '2-digit', hour12: false}).format(date),
  );
  return hour % 24;
}

/** 08:00 IST after `date` when it falls in quiet hours (22:00–08:00 IST), otherwise null. */
function quietHoursEnd(date) {
  const hour = istHour(date);
  if (hour >= QUIET_START_HOUR) {
    return new Date(istAt(istDayKey(new Date(date.getTime() + 24 * HOUR_MS)), QUIET_END_HOUR));
  }
  if (hour < QUIET_END_HOUR) {
    return new Date(istAt(istDayKey(date), QUIET_END_HOUR));
  }
  return null;
}

function isDuplicateKeyError(err) {
  return err?.code === 11000;
}

async function insertQueueRow(fields) {
  try {
    return await CallerPushQueue.create(fields);
  } catch (err) {
    if (isDuplicateKeyError(err)) return null;
    throw err;
  }
}

/** Sockets in a realtime room. Only this instance's sockets are visible. */
async function roomSockets(room) {
  const {getIo} = require('../realtime/io');
  const io = getIo();
  if (!io) return [];
  try {
    return await io.in(room).fetchSockets();
  } catch {
    return [];
  }
}

/** The caller has the app in the foreground on some connected socket. */
async function isCallerInApp(callerId) {
  const sockets = await roomSockets(`caller:${callerId}`);
  return sockets.some(socket => socket.data?.foreground === true);
}

async function isViewingConversation(callerId, conversationId) {
  const sockets = await roomSockets(`conversation:${conversationId}`);
  return sockets.some(
    socket =>
      socket.data?.foreground === true &&
      socket.auth?.role === 'caller' &&
      String(socket.auth.userId) === String(callerId),
  );
}

/** Either side has blocked the other. */
async function isBlockedPair(callerId, receiverId) {
  const count = await ChatBlock.countDocuments({
    $or: [
      {blockerRole: 'caller', blockerId: String(callerId), blockedRole: 'receiver', blockedId: String(receiverId)},
      {blockerRole: 'receiver', blockerId: String(receiverId), blockedRole: 'caller', blockedId: String(callerId)},
    ],
  });
  return count > 0;
}

/**
 * Queues a device push for one caller event. Chat messages are grouped into a single
 * pending push per conversation. Events already queued (same dedupe key) are ignored.
 * Returns the queue row, or null when nothing was queued.
 */
async function enqueueCallerPush({
  callerId,
  type,
  title,
  body = '',
  data = {},
  notificationId = null,
  pushKey = null,
  scheduledAt = new Date(),
}) {
  const rule = callerEventRule(type);
  if (!rule || !callerId || !title) return null;

  if (rule.category === 'chat') {
    return queueChatMessage({callerId, title, body, data, notificationId});
  }
  const key = pushKey || notificationId || crypto.randomUUID();
  return insertQueueRow({
    callerId: String(callerId),
    type,
    category: rule.category,
    urgent: rule.urgent,
    title,
    body,
    data,
    notificationId,
    scheduledAt: new Date(scheduledAt),
    dedupeKey: `${type}:${callerId}:${key}`,
  });
}

async function queueChatMessage({callerId, title, body, data, notificationId}) {
  const conversationId = String(data?.conversationId || '');
  if (!conversationId) return null;
  const groupKey = `chat:${callerId}:${conversationId}`;
  // A retry covers the race where two first messages insert the same pending group.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await CallerPushQueue.findOneAndUpdate(
        {groupKey, status: 'pending'},
        {
          $inc: {count: 1},
          $set: {title, body, data, notificationId},
          $setOnInsert: {
            id: crypto.randomUUID(),
            callerId: String(callerId),
            type: 'new_message',
            category: 'chat',
            urgent: false,
            scheduledAt: new Date(Date.now() + CHAT_GROUP_DELAY_MS),
          },
        },
        {upsert: true, new: true, setDefaultsOnInsert: true},
      ).lean();
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
  }
  return null;
}

/**
 * Queues "followed receiver is online" pushes. Each is due 2 minutes after the
 * receiver came online; dispatch re-checks that the receiver is still online.
 */
async function enqueueReceiverOnlinePushes({receiverId, sessionStartedAt, callerIds, receiverName, avatarUrl = ''}) {
  const startMs = new Date(sessionStartedAt).getTime();
  if (!receiverId || Number.isNaN(startMs) || !callerIds?.length) return 0;
  const scheduledAt = new Date(startMs + ONLINE_STABLE_MS);
  const sessionIso = new Date(startMs).toISOString();
  let queued = 0;
  for (const callerId of callerIds) {
    const row = await insertQueueRow({
      callerId: String(callerId),
      type: 'receiver_online',
      category: 'followed_online',
      urgent: false,
      title: `${receiverName} is online now`,
      body: 'Start a video call before she gets busy.',
      data: {receiverId: String(receiverId), receiverName, avatarUrl, sessionStartedAt: sessionIso},
      scheduledAt,
      dedupeKey: `receiver_online:${callerId}:${receiverId}:${startMs}`,
    });
    if (row) queued += 1;
  }
  return queued;
}

/**
 * Queues one promotional push per eligible caller (offers and campaigns).
 * `pushKey` identifies the campaign so a repeat send does not queue again.
 */
async function broadcastPromotion({title, body, pushKey, data = {}}) {
  if (!pushKey) throw httpError('Promotion push needs a key.', 400);
  const callerIds = await eligibleCallerIds();
  const now = new Date();
  let queued = 0;
  for (let i = 0; i < callerIds.length; i += BATCH) {
    const rows = callerIds.slice(i, i + BATCH).map(callerId => ({
      id: crypto.randomUUID(),
      callerId,
      type: 'offer',
      category: 'promotions',
      urgent: false,
      title,
      body,
      data,
      scheduledAt: now,
      dedupeKey: `offer:${callerId}:${pushKey}`,
    }));
    try {
      await CallerPushQueue.insertMany(rows, {ordered: false});
    } catch (err) {
      if (!isDuplicateKeyError(err) && !err?.writeErrors?.every(e => e.code === 11000)) throw err;
    }
    queued += rows.length;
  }
  return queued;
}

/** Promotion pushes actually sent to this caller in the last 7 days (for the weekly cap). */
async function promotionsSentThisWeek(callerId, now) {
  return CallerPushQueue.countDocuments({
    callerId,
    category: 'promotions',
    status: 'sent',
    sentAt: {$gte: new Date(now.getTime() - 7 * 24 * HOUR_MS)},
  });
}

/** Receiver online push: the receiver must still be in the same online session, and the caller's cooldown is claimed here. */
async function claimOnlineSlot(row, now) {
  const receiverId = String(row.data?.receiverId || '');
  const startedAt = new Date(row.data?.sessionStartedAt || 0);
  if (!receiverId || Number.isNaN(startedAt.getTime())) return {ok: false, reason: 'bad_payload'};

  const receiver = await Receiver.findOne({id: receiverId})
    .select('status isOnline blockedAt')
    .lean();
  if (!receiver || receiver.status !== 'active' || receiver.blockedAt || !receiver.isOnline) {
    return {ok: false, reason: 'receiver_offline'};
  }
  const stillOnline = await ReceiverOnlineSession.exists({receiverId, startedAt, endedAt: null});
  if (!stillOnline) return {ok: false, reason: 'receiver_went_offline'};
  if (now.getTime() - startedAt.getTime() < ONLINE_STABLE_MS) {
    return {ok: false, reason: 'not_stable_yet', defer: new Date(startedAt.getTime() + ONLINE_STABLE_MS)};
  }
  if (await isBlockedPair(row.callerId, receiverId)) return {ok: false, reason: 'blocked'};

  const claimed = await Follow.findOneAndUpdate(
    {
      callerId: row.callerId,
      receiverId,
      $or: [
        {lastOnlinePushAt: null},
        {lastOnlinePushAt: {$lte: new Date(now.getTime() - ONLINE_COOLDOWN_MS)}},
      ],
    },
    {$set: {lastOnlinePushAt: now}},
  ).lean();
  if (!claimed) {
    const follows = await Follow.exists({callerId: row.callerId, receiverId});
    return {ok: false, reason: follows ? 'cooldown' : 'not_following'};
  }
  return {ok: true};
}

/**
 * Decides what happens to one claimed queue row.
 * → {action: 'send', title, body, data, notificationId, tokens}
 * → {action: 'defer', at, attempts?}
 * → {action: 'skip', reason, notificationId?}
 */
async function evaluateCallerEvent(row, now) {
  if (row.audience === 'receiver') return evaluateReceiverQueued(row, now);
  const rule = callerEventRule(row.type);
  if (!rule) return {action: 'skip', reason: 'unknown_type'};

  // Quiet hours: non-urgent events wait until 08:00 IST.
  if (!row.urgent) {
    const end = quietHoursEnd(now);
    if (end) return {action: 'defer', at: end};
  }

  const caller = await Caller.findOne({id: row.callerId})
    .select('isBlocked isSuspended deletedAt pushNotificationsEnabled notificationPreferences')
    .lean();
  if (!caller || caller.isBlocked || caller.isSuspended || caller.deletedAt) {
    return {action: 'skip', reason: 'caller_inactive'};
  }

  let notificationId = row.notificationId || null;
  let body = row.body;

  if (row.type === 'receiver_online') {
    const slot = await claimOnlineSlot(row, now);
    if (slot.defer) return {action: 'defer', at: slot.defer};
    if (!slot.ok) return {action: 'skip', reason: slot.reason};
    // The in-app notification is created now, so the inbox only shows online events that were actually sent.
    const inbox = await require('./notification.service').createForCaller({
      callerId: row.callerId,
      type: 'receiver_online',
      title: row.title,
      body: row.body,
      data: row.data,
      dedupeMinutes: 30,
      skipPush: true,
    });
    notificationId = inbox?.id || null;
  }

  if (row.type === 'new_message') {
    const conversation = await Conversation.findOne({id: String(row.data?.conversationId || '')})
      .select('callerId receiverId callerUnread')
      .lean();
    if (!conversation || !(Number(conversation.callerUnread) > 0)) {
      return {action: 'skip', reason: 'already_read'};
    }
    if (await isBlockedPair(row.callerId, conversation.receiverId)) return {action: 'skip', reason: 'blocked'};
    if (await isViewingConversation(row.callerId, conversation.id)) {
      return {action: 'skip', reason: 'viewing_conversation'};
    }
    if (row.count > 1) body = `${row.count} new messages · ${row.body}`;
  }

  if (row.type === 'missed_call' && row.data?.receiverId) {
    if (await isBlockedPair(row.callerId, row.data.receiverId)) return {action: 'skip', reason: 'blocked', notificationId};
  }

  if (rule.category === 'promotions') {
    const inCall = await Call.exists({callerId: row.callerId, status: {$in: ACTIVE_CALL_STATUSES}});
    if (inCall) {
      if (row.attempts + 1 >= PROMO_MAX_DEFERRALS) return {action: 'skip', reason: 'active_call'};
      return {action: 'defer', at: new Date(now.getTime() + PROMO_DEFER_MS), attempts: row.attempts + 1};
    }
    if ((await promotionsSentThisWeek(row.callerId, now)) >= PROMO_WEEKLY_CAP) {
      return {action: 'skip', reason: 'weekly_cap', notificationId};
    }
  }

  if (caller.pushNotificationsEnabled === false) return {action: 'skip', reason: 'push_disabled', notificationId};
  if (caller.notificationPreferences?.[rule.pref] === false) {
    return {action: 'skip', reason: 'preference_off', notificationId};
  }
  if (await isCallerInApp(row.callerId)) return {action: 'skip', reason: 'app_active', notificationId};

  const tokens = await PushDeviceToken.find({callerId: row.callerId, ownerType: 'caller', active: true}).lean();
  if (!tokens.length) return {action: 'skip', reason: 'no_active_device', notificationId};

  return {action: 'send', title: row.title, body, data: row.data || {}, notificationId, tokens};
}

/** Sends the ready rows over Expo and returns the per-row outcome. */
async function sendCallerEventPushes(ready) {
  const messages = [];
  const owners = [];
  ready.forEach((item, index) => {
    for (const device of item.tokens) {
      messages.push({
        to: device.token,
        title: item.title,
        body: item.body,
        sound: 'default',
        channelId: item.channelId || CALLER_CHANNEL_ID,
        priority: 'high',
        ...(item.row.type === 'recharge_success' ? {categoryId: 'recharge_success'} : {}),
        ...(item.ttl ? {ttl: item.ttl} : {}),
        data: {
          ...item.data,
          type: item.row.type,
          notificationId: item.notificationId || '',
          queueId: item.row.id,
        },
      });
      owners.push({index, token: device.token});
    }
  });

  const outcomes = new Map(); // index → {ok, tickets, errors, networkError}
  const entryFor = index => {
    if (!outcomes.has(index)) outcomes.set(index, {ok: 0, tickets: [], errors: []});
    return outcomes.get(index);
  };
  let networkError = '';
  for (let i = 0; i < messages.length; i += 100) {
    try {
      const tickets = await expoPost(EXPO_SEND_URL, messages.slice(i, i + 100));
      tickets.forEach((ticket, offset) => {
        const owner = owners[i + offset];
        const entry = entryFor(owner.index);
        if (ticket.status === 'ok') {
          entry.ok += 1;
          entry.tickets.push({ticketId: ticket.id, token: owner.token});
          return;
        }
        const reason = ticket.details?.error || ticket.message || 'send_error';
        entry.errors.push(reason);
        PushDeviceToken.updateOne(
          {token: owner.token},
          reason === 'DeviceNotRegistered'
            ? {$set: {active: false, lastError: reason}}
            : {$inc: {failureCount: 1}, $set: {lastError: reason}},
        ).catch(() => undefined);
      });
    } catch (err) {
      networkError = err.message || 'network_error';
      console.error('[callerEvents.send]', networkError);
    }
  }
  return {outcomes, networkError};
}

/**
 * Scheduler pass for caller event pushes: claims due rows, applies the send-time
 * rules, sends, and records the outcome. Overlapping passes are skipped.
 */
let dispatchingCallerEvents = false;

async function dispatchCallerEvents(now = new Date()) {
  if (dispatchingCallerEvents) return 0;
  dispatchingCallerEvents = true;
  try {
    // Rows left in "sending" by a crashed pass go back to pending.
    await CallerPushQueue.updateMany(
      {status: 'sending', updatedAt: {$lt: new Date(now.getTime() - 10 * MIN_MS)}},
      {$set: {status: 'pending'}},
    );
    const due =await CallerPushQueue.find({status: 'pending', scheduledAt: {$lte: now}})
      .sort({scheduledAt: 1})
      .limit(BATCH)
      .lean();
    if (!due.length) return 0;

    const claimed = [];
    for (const row of due) {
      const result = await CallerPushQueue.updateOne(
        {id: row.id, status: 'pending'},
        {$set: {status: 'sending'}},
      );
      if (result.modifiedCount) claimed.push(row);
    }
    if (!claimed.length) return 0;

    const ops = [];
    const setRow = (row, $set) => ops.push({updateOne: {filter: {id: row.id}, update: {$set}}});
    const retryOrFail = (row, reason) => {
      const attempts = (row.attempts || 0) + 1;
      if (attempts < QUEUE_MAX_ATTEMPTS) {
        setRow(row, {status: 'pending', attempts, scheduledAt: new Date(now.getTime() + QUEUE_RETRY_MS)});
      } else {
        setRow(row, {status: 'failed', attempts, skipReason: reason});
      }
    };

    const ready = [];
    for (const row of claimed) {
      let verdict;
      try {
        verdict = await evaluateCallerEvent(row, now);
      } catch (err) {
        console.error('[callerEvents.evaluate]', err.message || err);
        retryOrFail(row, 'evaluate_error');
        continue;
      }
      if (verdict.action === 'defer') {
        setRow(row, {
          status: 'pending',
          scheduledAt: verdict.at,
          ...(verdict.attempts !== undefined ? {attempts: verdict.attempts} : {}),
        });
      } else if (verdict.action === 'skip') {
        setRow(row, {
          status: 'skipped',
          skipReason: verdict.reason,
          ...(verdict.notificationId ? {notificationId: verdict.notificationId} : {}),
        });
      } else {
        ready.push({row, ...verdict});
      }
    }

    if (ready.length) {
      const {outcomes, networkError} = await sendCallerEventPushes(ready);
      ready.forEach((item, index) => {
        const row = item.row;
        const entry = outcomes.get(index);
        if (entry?.ok > 0) {
          setRow(row, {
            status: 'sent',
            sentAt: now,
            tickets: entry.tickets,
            notificationId: item.notificationId || null,
          });
        } else if (!entry && networkError) {
          retryOrFail(row, networkError);
        } else if (entry?.errors.length && entry.errors.every(e => e === 'DeviceNotRegistered')) {
          setRow(row, {status: 'skipped', skipReason: 'no_valid_device'});
        } else {
          setRow(row, {
            status: 'failed',
            skipReason: entry?.errors[0] || networkError || 'send_failed',
          });
        }
      });
    }

    if (ops.length) await CallerPushQueue.bulkWrite(ops, {ordered: false});
    return claimed.length;
  } finally {
    dispatchingCallerEvents = false;
  }
}

// ---------------------------------------------------------------------------
// Receiver event pushes
// ---------------------------------------------------------------------------
// Incoming calls are sent immediately (sendIncomingCallPush). Everything else is
// queued like caller events. Preferences only gate device pushes; the inbox
// always keeps the record. Essential account events ignore preferences.

const RECEIVER_CHANNEL_ID = 'receiver-updates';
const INCOMING_CALL_CHANNEL_ID = 'incoming-calls';
const INCOMING_CALL_TTL_SECONDS = 45;
const MISSED_CHAT_DELAY_MS = 30 * MIN_MS;
const KYC_REMINDER_INTERVAL_MS = 3 * 24 * HOUR_MS;
const KYC_MIN_AGE_MS = 24 * HOUR_MS;

const ACCOUNT_RULE = {category: 'account', urgent: true, essential: true, pref: null};
const WITHDRAWAL_RULE = {category: 'withdrawals', urgent: true, pref: 'withdrawalUpdates'};

const RECEIVER_EVENT_RULES = {
  incoming_call: {category: 'incoming_calls', urgent: true, essential: true, pref: null},
  missed_call: {category: 'missed_calls', urgent: false, pref: 'incomingCallAlerts'},
  new_message: {category: 'chat', urgent: false, pref: 'chatMessages', group: 'chat'},
  chat_request: {category: 'chat', urgent: false, pref: 'chatMessages', group: 'chat'},
  missed_chat_request: {category: 'chat', urgent: false, pref: 'chatMessages'},
  earnings_credit: {category: 'earnings', urgent: false, pref: 'earningsUpdates', group: 'earnings'},
  withdraw_submitted: WITHDRAWAL_RULE,
  withdraw_approved: WITHDRAWAL_RULE,
  withdraw_failed: WITHDRAWAL_RULE,
  withdraw_success: WITHDRAWAL_RULE,
  admin_blocked: ACCOUNT_RULE,
  admin_suspended: ACCOUNT_RULE,
  admin_rejected: ACCOUNT_RULE,
  admin_warned: ACCOUNT_RULE,
  admin_activated: ACCOUNT_RULE,
  admin_approved: ACCOUNT_RULE,
  kyc_pending: {category: 'account', urgent: false, pref: 'accountUpdates'},
  level_up: {category: 'milestones', urgent: false, pref: 'accountUpdates'},
  milestone_reached: {category: 'milestones', urgent: false, pref: 'accountUpdates'},
  new_follower: {category: 'social', urgent: false, pref: null},
  announcement: {category: 'announcements', urgent: false, pref: 'adminAnnouncements'},
  offer: {category: 'promotions', urgent: false, pref: 'promotions', promo: true},
};

function receiverEventRule(type) {
  return RECEIVER_EVENT_RULES[type] || null;
}

/** True when a receiver notification type is sent as a queued device push (incoming calls are not queued). */
function isReceiverEventType(type) {
  return type !== 'incoming_call' && Boolean(receiverEventRule(type));
}

const formatRupees = amount => `₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}`;

/** The receiver's app is in the foreground on some connected socket. */
async function isReceiverInApp(receiverId) {
  const sockets = await roomSockets(`receiver:${receiverId}`);
  return sockets.some(socket => socket.data?.foreground === true);
}

async function isReceiverViewingConversation(receiverId, conversationId) {
  const sockets = await roomSockets(`conversation:${conversationId}`);
  return sockets.some(
    socket =>
      socket.data?.foreground === true &&
      socket.auth?.role === 'receiver' &&
      String(socket.auth.receiverId) === String(receiverId),
  );
}

/** Creates or updates the one pending group row for `groupKey`. Concurrent first events are retried. */
async function upsertGroupRow({groupKey, base, scheduledAt, set = {}, inc = {}}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await CallerPushQueue.findOneAndUpdate(
        {groupKey, status: 'pending'},
        {
          $inc: {count: 1, ...inc},
          $set: {...set, notificationId: base.notificationId},
          $setOnInsert: {
            id: crypto.randomUUID(),
            scheduledAt,
            audience: base.audience,
            receiverId: base.receiverId,
            callerId: base.callerId,
            type: base.type,
            category: base.category,
            urgent: base.urgent,
          },
        },
        {upsert: true, new: true},
      ).lean();
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
  }
  return null;
}

/** Receiver promotion pushes sent in the last 7 days (for the weekly cap). */
async function receiverPromotionsSentThisWeek(receiverId, now) {
  return CallerPushQueue.countDocuments({
    audience: 'receiver',
    receiverId: String(receiverId),
    category: 'promotions',
    status: 'sent',
    sentAt: {$gte: new Date(now.getTime() - 7 * 24 * HOUR_MS)},
  });
}

/**
 * Queues a device push for a receiver event. Chat messages and earnings are grouped
 * into one pending push each. A first message also schedules a "missed chat request"
 * check 30 minutes later. Duplicate events (same key) are ignored.
 */
async function enqueueReceiverPush({receiverId, type, title, body = '', data = {}, notificationId = null, pushKey = null}) {
  const rule = receiverEventRule(type);
  if (!isReceiverEventType(type) || !receiverId || !title) return null;
  const now = new Date();
  const base = {
    audience: 'receiver',
    receiverId: String(receiverId),
    callerId: '',
    type,
    category: rule.category,
    urgent: Boolean(rule.urgent),
    title,
    body,
    data,
    notificationId,
  };

  if (rule.group === 'chat') {
    const conversationId = String(data?.conversationId || '');
    if (!conversationId) return null;
    const row = await upsertGroupRow({
      groupKey: `chat:r:${receiverId}:${conversationId}`,
      base,
      scheduledAt: new Date(now.getTime() + CHAT_GROUP_DELAY_MS),
      set: {title, body, data},
    });
    if (type === 'chat_request') {
      await insertQueueRow({
        ...base,
        type: 'missed_chat_request',
        category: 'chat',
        urgent: false,
        title: 'Missed chat request',
        body: `${data?.callerName || 'A caller'} tried to start a chat with you.`,
        notificationId: null,
        scheduledAt: new Date(now.getTime() + MISSED_CHAT_DELAY_MS),
        dedupeKey: `missed_chat_request:${receiverId}:${conversationId}`,
      });
    }
    return row;
  }

  if (rule.group === 'earnings') {
    const amount = Number(data?.amountInr) || 0;
    return upsertGroupRow({
      groupKey: `earnings:r:${receiverId}`,
      base,
      scheduledAt: new Date(now.getTime() + CHAT_GROUP_DELAY_MS),
      set: {title, body: ''},
      inc: {'data.amountInr': amount},
    });
  }

  const key = pushKey || notificationId || crypto.randomUUID();
  return insertQueueRow({
    ...base,
    scheduledAt: now,
    dedupeKey: `${type}:${receiverId}:${key}`,
  });
}

/**
 * Data-only push (no title/body) at high priority. The receiver app's native messaging service
 * shows the full-screen incoming call from it. With a notification payload Android would show a
 * plain tray notification and skip that service. Returns how many devices accepted it.
 */
async function sendDataOnlyPush(tokens, data, {ttl} = {}) {
  const messages = tokens.map(device => ({
    to: device.token,
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, value == null ? '' : String(value)]),
    ),
    priority: 'high',
    ...(ttl ? {ttl} : {}),
  }));
  let sent = 0;
  for (let i = 0; i < messages.length; i += BATCH) {
    const tickets = await expoPost(EXPO_SEND_URL, messages.slice(i, i + BATCH));
    tickets.forEach((ticket, offset) => {
      const token = tokens[i + offset].token;
      if (ticket.status === 'ok') {
        sent += 1;
        return;
      }
      const reason = ticket.details?.error || ticket.message || 'send_error';
      PushDeviceToken.updateOne(
        {token},
        reason === 'DeviceNotRegistered'
          ? {$set: {active: false, lastError: reason}}
          : {$inc: {failureCount: 1}, $set: {lastError: reason}},
      ).catch(() => undefined);
    });
  }
  return sent;
}

/**
 * Sends an incoming-call push right away, once per call. Skipped when the call is no longer
 * ringing, the receiver's app is open (the socket rings it), or either side is blocked.
 */
async function sendIncomingCallPush(callId) {
  const call = await Call.findOne({id: String(callId)})
    .select('callerId receiverId status providerPayload')
    .lean();
  if (!call || call.status !== 'ringing' || !call.receiverId || call.providerPayload?.isCallback) {
    return {sent: 0, reason: 'not_ringing'};
  }
  const receiver = await Receiver.findOne({id: call.receiverId})
    .select('status blockedAt deletedAt')
    .lean();
  if (!receiver || receiver.status !== 'active' || receiver.blockedAt || receiver.deletedAt) {
    return {sent: 0, reason: 'receiver_inactive'};
  }
  if (await isBlockedPair(call.callerId, call.receiverId)) return {sent: 0, reason: 'blocked'};
  if (await isReceiverInApp(call.receiverId)) return {sent: 0, reason: 'app_active'};

  const [caller, tokens] = await Promise.all([
    Caller.findOne({id: call.callerId}).select('name avatarUrl').lean(),
    PushDeviceToken.find({receiverId: call.receiverId, ownerType: 'receiver', active: true}).lean(),
  ]);
  if (!tokens.length) return {sent: 0, reason: 'no_active_device'};

  const callerName = caller?.name || 'A caller';
  const callData = {
    type: 'incoming_call',
    callId: String(callId),
    callerId: call.callerId,
    callerName,
    avatarUrl: caller?.avatarUrl || '',
  };
  // Builds with the native full-screen service get the data-only push. Older builds keep the
  // notification push they already handle, so they do not go silent.
  const nativeTokens = tokens.filter(device => device.nativeCallAlerts === true);
  const legacyTokens = tokens.filter(device => device.nativeCallAlerts !== true);
  const [nativeSent, legacySent] = await Promise.all([
    nativeTokens.length
      ? sendDataOnlyPush(nativeTokens, callData, {ttl: INCOMING_CALL_TTL_SECONDS})
      : 0,
    legacyTokens.length
      ? sendCallerEventPushes([
          {
            row: {id: `incoming:${call.receiverId}:${callId}`, type: 'incoming_call'},
            title: 'Incoming video call',
            body: `${callerName} is calling you`,
            data: callData,
            notificationId: null,
            tokens: legacyTokens,
            channelId: INCOMING_CALL_CHANNEL_ID,
            ttl: INCOMING_CALL_TTL_SECONDS,
          },
        ]).then(({outcomes}) => outcomes.get(0)?.ok || 0)
      : 0,
  ]);
  return {sent: nativeSent + legacySent};
}

/** Evaluates a queued receiver row at send time. Mirrors the caller rules. */
async function evaluateReceiverQueued(row, now) {
  const rule = receiverEventRule(row.type);
  if (!rule) return {action: 'skip', reason: 'unknown_type'};

  if (!row.urgent) {
    const end = quietHoursEnd(now);
    if (end) return {action: 'defer', at: end};
  }

  const receiver = await Receiver.findOne({id: row.receiverId})
    .select('status blockedAt deletedAt notificationPreferences')
    .lean();
  if (!receiver || receiver.deletedAt) return {action: 'skip', reason: 'receiver_inactive'};
  // Account events still reach a blocked or rejected receiver; everything else needs an active account.
  if (rule.category !== 'account' && (receiver.status !== 'active' || receiver.blockedAt)) {
    return {action: 'skip', reason: 'receiver_inactive'};
  }

  let title = row.title;
  let body = row.body;
  let notificationId = row.notificationId || null;
  const skip = reason => ({action: 'skip', reason, notificationId});

  if (rule.group === 'chat' || row.type === 'missed_chat_request') {
    const conversation = await Conversation.findOne({id: String(row.data?.conversationId || '')})
      .select('callerId receiverId receiverUnread')
      .lean();
    if (!conversation) return skip('conversation_missing');
    if (!(Number(conversation.receiverUnread) > 0)) return skip('already_read');
    if (await isBlockedPair(conversation.callerId, row.receiverId)) return skip('blocked');
    if (await isReceiverViewingConversation(row.receiverId, conversation.id)) {
      return skip('viewing_conversation');
    }
    if (row.type === 'missed_chat_request') {
      // The inbox item is created when the push is actually due.
      const inbox = await require('./notification.service').createForReceiver({
        receiverId: row.receiverId,
        type: 'missed_chat_request',
        title,
        body,
        data: row.data || {},
        skipPush: true,
      });
      notificationId = inbox?.id || null;
    } else if (row.count > 1) {
      body = `${row.count} new messages · ${row.body}`;
    }
  }

  if (rule.group === 'earnings') {
    title = 'Earnings credited';
    const amount = Number(row.data?.amountInr) || 0;
    body = `${formatRupees(amount)} added to your wallet${row.count > 1 ? ` from ${row.count} chats` : ''}.`;
  }

  if (row.type === 'missed_call' && row.data?.callerId) {
    if (await isBlockedPair(row.data.callerId, row.receiverId)) return skip('blocked');
  }

  if (rule.promo) {
    const inCall = await Call.exists({receiverId: row.receiverId, status: {$in: ACTIVE_CALL_STATUSES}});
    if (inCall) {
      if (row.attempts + 1 >= PROMO_MAX_DEFERRALS) return skip('active_call');
      return {action: 'defer', at: new Date(now.getTime() + PROMO_DEFER_MS), attempts: row.attempts + 1};
    }
    if ((await receiverPromotionsSentThisWeek(row.receiverId, now)) >= PROMO_WEEKLY_CAP) {
      return skip('weekly_cap');
    }
  }

  if (!rule.essential && rule.pref && receiver.notificationPreferences?.[rule.pref] === false) {
    return skip('preference_off');
  }
  if (await isReceiverInApp(row.receiverId)) return skip('app_active');

  const tokens = await PushDeviceToken.find({
    receiverId: row.receiverId,
    ownerType: 'receiver',
    active: true,
  }).lean();
  if (!tokens.length) return skip('no_active_device');

  return {action: 'send', title, body, data: row.data || {}, notificationId, tokens, channelId: RECEIVER_CHANNEL_ID};
}

/**
 * Queues one push per receiver for an admin broadcast (announcement or offer).
 * `items` is [{receiverId, notificationId}]; each inbox item already exists.
 */
async function queueReceiverBroadcast({type, title, body, pushKey, data = {}, items}) {
  if (!isReceiverEventType(type) || !pushKey) return 0;
  const rule = receiverEventRule(type);
  const now = new Date();
  let queued = 0;
  for (let i = 0; i < items.length; i += BATCH) {
    const rows = items.slice(i, i + BATCH).map(item => ({
      id: crypto.randomUUID(),
      audience: 'receiver',
      receiverId: String(item.receiverId),
      callerId: '',
      type,
      category: rule.category,
      urgent: false,
      title,
      body,
      data,
      notificationId: item.notificationId || null,
      scheduledAt: now,
      dedupeKey: `${type}:${item.receiverId}:${pushKey}`,
    }));
    try {
      await CallerPushQueue.insertMany(rows, {ordered: false});
    } catch (err) {
      if (!isDuplicateKeyError(err) && !err?.writeErrors?.every(e => e.code === 11000)) throw err;
    }
    queued += rows.length;
  }
  return queued;
}

let lastKycSweepAt = 0;

/** Reminds receivers whose verification is still pending. At most every 3 days each, sweep at most hourly. */
async function runKycReminders(now = new Date()) {
  if (now.getTime() - lastKycSweepAt < HOUR_MS) return 0;
  lastKycSweepAt = now.getTime();
  const due = await Receiver.find({
    status: {$in: ['pending_onboarding', 'draft']},
    deletedAt: null,
    createdAt: {$lte: new Date(now.getTime() - KYC_MIN_AGE_MS)},
    $or: [
      {kycReminderAt: null},
      {kycReminderAt: {$lte: new Date(now.getTime() - KYC_REMINDER_INTERVAL_MS)}},
    ],
  })
    .select('id')
    .limit(500)
    .lean();
  const notificationService = require('./notification.service');
  const bucket = Math.floor(now.getTime() / KYC_REMINDER_INTERVAL_MS);
  for (const receiver of due) {
    await Receiver.updateOne({id: receiver.id}, {$set: {kycReminderAt: now}});
    await notificationService.createForReceiver({
      receiverId: receiver.id,
      type: 'kyc_pending',
      title: 'Complete your verification',
      body: 'Finish your verification to start receiving calls.',
      data: {},
      pushKey: `kyc:${bucket}`,
    });
  }
  return due.length;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

let ticking = false;

/** One scheduler pass. Overlapping passes are skipped. */
async function tick(now = new Date()) {
  if (ticking) return;
  ticking = true;
  try {
    const settings = await getSettings();
    if (settings.enabled) {
      await planToday(now, settings);
      await dispatchDue(now);
    }
    await runKycReminders(now).catch(err =>
      console.error('[kycReminders]', err.message || err),
    );
    await checkReceipts(now);
    await attributeEngagement(now, settings);
  } finally {
    ticking = false;
  }
}

// ---------------------------------------------------------------------------
// Admin reporting
// ---------------------------------------------------------------------------

function defaultRange(now = new Date()) {
  const to = istDayKey(now);
  const from = istDayKey(new Date(now.getTime() - 6 * 24 * HOUR_MS));
  return {from, to};
}

async function getReport({from, to} = {}) {
  const range = from && to ? {from, to} : defaultRange();
  const match = {dayKey: {$gte: range.from, $lte: range.to}};
  const counters = {
    scheduled: {$sum: 1},
    sent: {$sum: {$cond: [{$eq: ['$status', 'sent']}, 1, 0]}},
    failed: {$sum: {$cond: [{$eq: ['$status', 'failed']}, 1, 0]}},
    skipped: {$sum: {$cond: [{$eq: ['$status', 'skipped']}, 1, 0]}},
    delivered: {$sum: {$cond: [{$eq: ['$receiptStatus', 'ok']}, 1, 0]}},
    clicked: {$sum: {$cond: [{$ne: ['$clickedAt', null]}, 1, 0]}},
    profileVisited: {$sum: {$cond: [{$ne: ['$profileVisitedAt', null]}, 1, 0]}},
    chats: {$sum: {$cond: [{$eq: ['$interactionType', 'chat']}, 1, 0]}},
    calls: {$sum: {$cond: [{$eq: ['$interactionType', 'call']}, 1, 0]}},
    interacted: {$sum: {$cond: [{$ne: ['$interactionType', null]}, 1, 0]}},
    interactedCallers: {$addToSet: {$cond: [{$ne: ['$interactionType', null]}, '$callerId', null]}},
  };

  const [byDay, bySlot, deviceCount, optedOut, eligibleCount] = await Promise.all([
    PushDelivery.aggregate([{$match: match}, {$group: {_id: '$dayKey', ...counters}}, {$sort: {_id: 1}}]),
    PushDelivery.aggregate([{$match: match}, {$group: {_id: '$slot', ...counters}}, {$sort: {_id: 1}}]),
    PushDeviceToken.countDocuments({active: true}),
    Caller.countDocuments({pushNotificationsEnabled: false}),
    eligibleCallerIds().then(ids => ids.length),
  ]);

  const shape = row => ({
    scheduled: row.scheduled || 0,
    sent: row.sent || 0,
    failed: row.failed || 0,
    skipped: row.skipped || 0,
    delivered: row.delivered || 0,
    clicked: row.clicked || 0,
    profileVisited: row.profileVisited || 0,
    chats: row.chats || 0,
    calls: row.calls || 0,
    interacted: row.interacted || 0,
    interactedCallers: Array.isArray(row.interactedCallers)
      ? row.interactedCallers.filter(Boolean).length
      : Number(row.interactedCallers || 0),
  });
  const days = byDay.map(row => ({dayKey: row._id, ...shape(row)}));
  const uniqueInteracted = await PushDelivery.distinct('callerId', {...match, interactionType: {$ne: null}});
  const totals = days.reduce((acc, row) => {
    for (const key of Object.keys(row)) {
      if (key !== 'dayKey') acc[key] = (acc[key] || 0) + row[key];
    }
    return acc;
  }, {});
  const rate = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

  return {
    range,
    totals: {
      ...shape(totals),
      interactedCallers: uniqueInteracted.length,
      clickRate: rate(totals.clicked || 0, totals.sent || 0),
      profileVisitRate: rate(totals.profileVisited || 0, totals.sent || 0),
      interactionRate: rate(totals.interacted || 0, totals.sent || 0),
      activeDevices: deviceCount,
      callersOptedOut: optedOut,
      eligibleCallers: eligibleCount,
    },
    days,
    bySlot: bySlot.map(row => ({slot: row._id, ...shape(row)})),
  };
}

async function listDeliveries({from, to, status, page = 1, limit = 25} = {}) {
  const range = from && to ? {from, to} : defaultRange();
  const query = {dayKey: {$gte: range.from, $lte: range.to}};
  if (status) query.status = status;
  const perPage = Math.min(100, Math.max(1, Number(limit) || 25));
  const pageNum = Math.max(1, Number(page) || 1);
  const [rows, total] = await Promise.all([
    PushDelivery.find(query)
      .sort({scheduledAt: -1})
      .skip((pageNum - 1) * perPage)
      .limit(perPage)
      .lean(),
    PushDelivery.countDocuments(query),
  ]);
  const callers = await Caller.find({id: {$in: [...new Set(rows.map(r => r.callerId))]}})
    .select('id name phone')
    .lean();
  const names = new Map(callers.map(c => [c.id, c]));
  const receivers = await Receiver.find({id: {$in: [...new Set(rows.map(r => r.receiverId))]}})
    .select('id name')
    .lean();
  const receiverNames = new Map(receivers.map(r => [r.id, r.name]));

  return {
    total,
    page: pageNum,
    limit: perPage,
    items: rows.map(row => ({
      id: row.id,
      dayKey: row.dayKey,
      slot: row.slot,
      scheduledAt: row.scheduledAt,
      sentAt: row.sentAt,
      status: row.status,
      skipReason: row.skipReason,
      receiptStatus: row.receiptStatus,
      receiptError: row.receiptError,
      title: row.title,
      body: row.body,
      callerId: row.callerId,
      callerName: names.get(row.callerId)?.name || '',
      callerPhone: names.get(row.callerId)?.phone || '',
      receiverId: row.receiverId,
      receiverName: receiverNames.get(row.receiverId) || '',
      clickedAt: row.clickedAt,
      profileVisitedAt: row.profileVisitedAt,
      interactionType: row.interactionType,
      interactedAt: row.interactedAt,
    })),
  };
}

module.exports = {
  tick,
  getSettings,
  toSettingsView,
  updateSettings,
  registerDevice,
  unregisterDevice,
  registerReceiverDevice,
  unregisterReceiverDevice,
  sendReceiverPush,
  sendCallerPush,
  getCallerPreference,
  setCallerPreference,
  recordClick,
  markProfileVisit,
  getReport,
  listDeliveries,
  DEFAULT_TEMPLATES,
  // Caller event pushes
  isCallerEventType,
  enqueueCallerPush,
  enqueueReceiverOnlinePushes,
  broadcastPromotion,
  dispatchCallerEvents,
  CALLER_CHANNEL_ID,
  // Receiver event pushes
  isReceiverEventType,
  enqueueReceiverPush,
  sendIncomingCallPush,
  queueReceiverBroadcast,
  runKycReminders,
  RECEIVER_CHANNEL_ID,
};
