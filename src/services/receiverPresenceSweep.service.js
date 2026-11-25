/**
 * Clears stale "Online" receivers.
 *
 * A receiver is marked online by the app's toggle. If the app is closed,
 * the phone dies or the network drops, nothing turns that flag off, so the
 * receiver stays "online" in admin, discovery and call routing.
 *
 * Every minute we look at receivers flagged online and, if their app
 * connection has been gone for STALE_MS and they are not on a live call,
 * turn them offline (same bookkeeping as the toggle: online minutes,
 * online session, presence broadcast).
 */
const Receiver = require('../models/Receiver');
const Call = require('../models/Call');

const SWEEP_INTERVAL_MS = 60 * 1000;
const STALE_MS = 2 * 60 * 1000;
const ACTIVE_CALL_STATUSES = ['ringing', 'accepted', 'connected'];

let timer = null;

async function sweepOnce(now = Date.now()) {
  const {isReceiverConnected, isDbRecentlySeen} = require('../realtime/io');
  const cutoff = now - STALE_MS;

  const candidates = await Receiver.find({isOnline: true})
    .select('id chatLastSeenAt onlineStartedAt')
    .lean();

  let closed = 0;
  for (const row of candidates) {
    // Live app connection → still online.
    if (isReceiverConnected(row.id)) continue;
    // Seen very recently (presence write-through) → still online.
    if (row.chatLastSeenAt && isDbRecentlySeen(row.chatLastSeenAt)) continue;
    // Just toggled on; the socket may not be connected yet.
    if (row.onlineStartedAt && new Date(row.onlineStartedAt).getTime() > cutoff) {
      continue;
    }
    // Never cut a live call.
    const onCall = await Call.exists({
      receiverId: row.id,
      status: {$in: ACTIVE_CALL_STATUSES},
    });
    if (onCall) continue;

    const doc = await Receiver.findOne({id: row.id});
    if (!doc || !doc.isOnline) continue;

    try {
      const leaderboard = require('./leaderboard.service');
      await leaderboard.accumulateOnlineSession(doc, new Date(now));
    } catch (err) {
      console.warn('[presence.sweep.accumulate]', err?.message || err);
    }
    doc.isOnline = false;
    await doc.save();

    try {
      require('./receiverOnlineSession.service').trackOffline(doc.id, new Date(now));
    } catch {
      /* optional */
    }
    try {
      require('./chat.service').broadcastPresenceForUser('receiver', doc.id, false);
    } catch {
      /* optional */
    }
    closed += 1;
  }

  if (closed) {
    console.log(`[presence.sweep] set ${closed} stale receiver(s) offline`);
  }
  return closed;
}

function start() {
  if (timer) return;
  timer = setInterval(() => {
    sweepOnce().catch(err =>
      console.error('[presence.sweep]', err?.message || err),
    );
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {start, stop, sweepOnce, STALE_MS};
