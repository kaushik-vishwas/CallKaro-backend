/**
 * Caller DAU / WAU / MAU.
 *
 * Active day (per user, IST calendar day):
 *   total duration ≥ 60s, counting ONLY sessions ≥ 30s.
 *
 * Rolling windows ending on end date E:
 *   DAU(E) = users active on E
 *   WAU(E) = users with ≥ 5 active days in [E-6, E]
 *   MAU(E) = users whose active days in [E-29, E] fall in ≥ 2 different
 *            calendar weeks (Mon–Sun, IST)
 *
 * Dashboard: Today / 7 / 30 days → E = today. 90 days → average of the
 * daily DAU/WAU/MAU values for each of the last 90 days (today included).
 */
const AppSession = require('../models/AppSession');
const UserActiveDay = require('../models/UserActiveDay');

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const MIN_SESSION_SEC = 30;
const MIN_ACTIVE_DAY_SEC = 60;
const MAX_SESSION_SEC = 12 * 60 * 60; // app left open; cap a single session
const MAX_BACKDATE_MS = 35 * DAY_MS; // offline queue tolerance
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ---------------------------------------------------------------------------
// IST day helpers (day index = whole days since 1970-01-01 IST)
// ---------------------------------------------------------------------------

function istDayIndex(ts) {
  return Math.floor((ts + IST_OFFSET_MS) / DAY_MS);
}

function dayKeyFromIndex(index) {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

function indexFromDayKey(key) {
  return Math.round(Date.parse(`${key}T00:00:00Z`) / DAY_MS);
}

/** Monday-based week id. 1970-01-01 was a Thursday → shift by 3. */
function weekIdOf(dayIndex) {
  return Math.floor((dayIndex + 3) / 7);
}

/** Split [startMs, endMs) into seconds per IST day. */
function splitByIstDay(startMs, endMs) {
  const parts = new Map();
  let cursor = startMs;
  while (cursor < endMs) {
    const idx = istDayIndex(cursor);
    const nextMidnight = (idx + 1) * DAY_MS - IST_OFFSET_MS;
    const sliceEnd = Math.min(endMs, nextMidnight);
    const key = dayKeyFromIndex(idx);
    parts.set(key, (parts.get(key) || 0) + (sliceEnd - cursor) / 1000);
    cursor = sliceEnd;
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

/** Validate + normalize one client session. Returns null when unusable. */
function parseSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = String(raw.sessionId || '').trim();
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const now = Date.now();
  const start = new Date(raw.startedAt).getTime();
  let end = new Date(raw.endedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  end = Math.min(end, now); // device clock slightly ahead
  if (end <= start) return null;
  if (start < now - MAX_BACKDATE_MS) return null;
  const durationSec = Math.min(MAX_SESSION_SEC, (end - start) / 1000);
  return {
    sessionId,
    startedAt: new Date(start),
    endedAt: new Date(start + durationSec * 1000),
    durationSec: Math.round(durationSec * 10) / 10,
  };
}

/**
 * Records sessions once each. Only a session that is newly inserted AND
 * ≥ 30s adds its time to the user's active days, so retries never inflate.
 */
async function recordSessions(userId, sessions) {
  let accepted = 0;
  let duplicates = 0;
  let invalid = 0;
  for (const raw of sessions) {
    const s = parseSession(raw);
    if (!s) {
      invalid += 1;
      continue;
    }
    const qualified = s.durationSec >= MIN_SESSION_SEC;
    let inserted = false;
    try {
      const res = await AppSession.updateOne(
        {userId, sessionId: s.sessionId},
        {$setOnInsert: {userId, ...s, qualified}},
        {upsert: true},
      );
      inserted = res.upsertedCount === 1;
    } catch (err) {
      if (err?.code !== 11000) throw err; // concurrent duplicate → skip
    }
    if (!inserted) {
      duplicates += 1;
      continue;
    }
    accepted += 1;
    if (!qualified) continue;

    const parts = splitByIstDay(s.startedAt.getTime(), s.endedAt.getTime());
    await UserActiveDay.bulkWrite(
      [...parts].map(([day, secs]) => ({
        updateOne: {
          filter: {userId, day},
          update: {$inc: {seconds: Math.round(secs * 10) / 10}},
          upsert: true,
        },
      })),
      {ordered: false},
    );
  }
  return {accepted, duplicates, invalid};
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

/** Pure computation — exported for tests. */
function computeMetrics(activeDaysByUser, endIndices) {
  const totals = {dau: 0, wau: 0, mau: 0};
  for (const days of activeDaysByUser.values()) {
    for (const end of endIndices) {
      if (days.has(end)) totals.dau += 1;

      let inWeek = 0;
      for (let d = end - 6; d <= end; d += 1) if (days.has(d)) inWeek += 1;
      if (inWeek >= 5) totals.wau += 1;

      const weeks = new Set();
      for (let d = end - 29; d <= end && weeks.size < 2; d += 1) {
        if (days.has(d)) weeks.add(weekIdOf(d));
      }
      if (weeks.size >= 2) totals.mau += 1;
    }
  }
  const n = endIndices.length;
  const round = v => (n === 1 ? v : Math.round((v / n) * 10) / 10);
  return {dau: round(totals.dau), wau: round(totals.wau), mau: round(totals.mau)};
}

async function getActiveUserMetrics(rangeDays = 7) {
  const todayIdx = istDayIndex(Date.now());
  const averaged = Number(rangeDays) === 90;
  const endIndices = averaged
    ? Array.from({length: 90}, (_, i) => todayIdx - 89 + i)
    : [todayIdx];
  const earliest = endIndices[0] - 29; // MAU looks back 30 days

  const rows = await UserActiveDay.find(
    {
      day: {$gte: dayKeyFromIndex(earliest), $lte: dayKeyFromIndex(todayIdx)},
      seconds: {$gte: MIN_ACTIVE_DAY_SEC},
    },
    {userId: 1, day: 1, _id: 0},
  ).lean();

  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.userId)) byUser.set(r.userId, new Set());
    byUser.get(r.userId).add(indexFromDayKey(r.day));
  }

  return {
    ...computeMetrics(byUser, endIndices),
    averaged,
    endDate: dayKeyFromIndex(todayIdx),
  };
}

module.exports = {
  recordSessions,
  getActiveUserMetrics,
  // exported for tests
  computeMetrics,
  splitByIstDay,
  parseSession,
  weekIdOf,
  istDayIndex,
};
