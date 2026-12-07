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

async function registerReceiverDevice(receiverId, {token, platform} = {}) {
  const value = String(token || "").trim();
  if (!TOKEN_PATTERN.test(value)) {
    throw httpError("Invalid push token.", 400);
  }
  const safePlatform = ["android", "ios"].includes(platform) ? platform : "unknown";
  const row = await PushDeviceToken.findOneAndUpdate(
    {token: value},
    {
      $set: {ownerType: "receiver", receiverId, platform: safePlatform, active: true, lastSeenAt: new Date(), failureCount: 0, lastError: ""},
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

async function getCallerPreference(callerId) {
  const caller = await Caller.findOne({id: callerId}).select('pushNotificationsEnabled').lean();
  return {pushNotificationsEnabled: caller?.pushNotificationsEnabled !== false};
}

async function setCallerPreference(callerId, enabled) {
  await Caller.updateOne(
    {id: callerId},
    {$set: {pushNotificationsEnabled: boolValue(enabled, 'Enabled')}},
  );
  return {pushNotificationsEnabled: enabled};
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
async function sendReceiverPush(receiverId, {title, body, data = {}} = {}) {
  const rows = await PushDeviceToken.find({
    ownerType: 'receiver',
    receiverId: String(receiverId),
    active: true,
  }).lean();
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
  getCallerPreference,
  setCallerPreference,
  recordClick,
  markProfileVisit,
  getReport,
  listDeliveries,
  DEFAULT_TEMPLATES,
};
