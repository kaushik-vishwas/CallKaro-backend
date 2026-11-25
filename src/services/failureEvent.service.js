const FailureEvent = require('../models/FailureEvent');
const {FAILURE_CATEGORIES} = require('../models/FailureEvent');

const DAY_MS = 24 * 60 * 60 * 1000;
// Offline-queued events can arrive late; accept up to 30 days back.
const MAX_BACKDATE_MS = 30 * DAY_MS;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function str(value, max = 200) {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  return v ? v.slice(0, max) : null;
}

function isValidPair(kind, category) {
  return Boolean(FAILURE_CATEGORIES[kind]?.includes(category));
}

function buildDedupKey({kind, category, refId, eventId}) {
  return refId
    ? `${kind}:${category}:ref:${refId}`
    : `${kind}:${category}:evt:${eventId}`;
}

function clampOccurredAt(value) {
  const now = Date.now();
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return new Date(now);
  return new Date(Math.min(now, Math.max(now - MAX_BACKDATE_MS, ts)));
}

/** Validates one client-reported event. Returns null when invalid. */
function parseClientEvent(raw, userId) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = str(raw.kind, 20);
  const category = str(raw.category, 20);
  if (!isValidPair(kind, category)) return null;
  const eventId = str(raw.eventId, 64);
  if (!eventId || !EVENT_ID_RE.test(eventId)) return null;
  const refId = str(raw.refId, 120);
  const httpStatus = Number(raw.httpStatus);

  return {
    dedupKey: buildDedupKey({kind, category, refId, eventId}),
    kind,
    category,
    source: 'client',
    app: 'caller',
    userId: userId || null,
    refId,
    stage: str(raw.stage, 40),
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    code: str(raw.code, 60),
    message: str(raw.message, 300),
    occurredAt: clampOccurredAt(raw.occurredAt),
  };
}

/** Insert-if-new. Returns true when this call created the row. */
async function insertOnce(doc) {
  try {
    const res = await FailureEvent.updateOne(
      {dedupKey: doc.dedupKey},
      {$setOnInsert: doc},
      {upsert: true},
    );
    return res.upsertedCount === 1;
  } catch (err) {
    if (err?.code === 11000) return false; // concurrent duplicate
    throw err;
  }
}

async function recordClientEvents(events, userId) {
  let accepted = 0;
  let duplicates = 0;
  let invalid = 0;
  for (const raw of events) {
    const doc = parseClientEvent(raw, userId);
    if (!doc) {
      invalid += 1;
      continue;
    }
    if (await insertOnce(doc)) accepted += 1;
    else duplicates += 1;
  }
  return {accepted, duplicates, invalid};
}

/**
 * Server-side hook (dropped calls, signature mismatch). Never throws —
 * failure tracking must not break the call / payment flow.
 */
function recordServerFailure(kind, category, {refId, userId, stage, message} = {}) {
  if (!isValidPair(kind, category) || !refId) return;
  insertOnce({
    dedupKey: buildDedupKey({kind, category, refId}),
    kind,
    category,
    source: 'server',
    app: 'server',
    userId: userId || null,
    refId: String(refId),
    stage: stage || null,
    message: message ? String(message).slice(0, 300) : null,
    occurredAt: new Date(),
  }).catch(err => console.warn('[failureEvent.record]', err?.message));
}

/**
 * Counts per kind & category since `since` (all time when omitted).
 * @returns {{call: {total, network, api, connection},
 *            payment: {total, network, api, gateway}}}
 */
async function getFailureSummary(since) {
  const rows = await FailureEvent.aggregate([
    {$match: since ? {occurredAt: {$gte: since}} : {}},
    {$group: {_id: {kind: '$kind', category: '$category'}, count: {$sum: 1}}},
  ]);
  const summary = {};
  for (const [kind, categories] of Object.entries(FAILURE_CATEGORIES)) {
    summary[kind] = {total: 0};
    for (const c of categories) summary[kind][c] = 0;
  }
  for (const row of rows) {
    const bucket = summary[row._id.kind];
    if (!bucket || !(row._id.category in bucket)) continue;
    bucket[row._id.category] = row.count;
    bucket.total += row.count;
  }
  return summary;
}

module.exports = {
  parseClientEvent,
  recordClientEvents,
  recordServerFailure,
  getFailureSummary,
};
