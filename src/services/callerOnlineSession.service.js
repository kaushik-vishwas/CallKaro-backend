const CallerOnlineSession = require('../models/CallerOnlineSession');

/** Close any open session for this caller. */
async function closeOnlineSession(callerId, endedAt = new Date()) {
  if (!callerId) return;
  await CallerOnlineSession.updateMany(
    {callerId: String(callerId), endedAt: null},
    {$set: {endedAt: new Date(endedAt)}},
  );
}

/** Start a session (closing a leftover open one first). */
async function openOnlineSession(callerId, startedAt = new Date()) {
  if (!callerId) return;
  const at = new Date(startedAt);
  await closeOnlineSession(callerId, at);
  await CallerOnlineSession.create({
    callerId: String(callerId),
    startedAt: at,
  });
}

/**
 * Called from the realtime layer when a caller's first socket connects or
 * their last one disconnects. Never rejects: session tracking must never
 * break presence handling.
 */
function trackOnline(callerId, at) {
  return openOnlineSession(callerId, at).catch(err =>
    console.warn('[callerOnlineSession.open]', err?.message || err),
  );
}

function trackOffline(callerId, at) {
  return closeOnlineSession(callerId, at).catch(err =>
    console.warn('[callerOnlineSession.close]', err?.message || err),
  );
}

module.exports = {
  openOnlineSession,
  closeOnlineSession,
  trackOnline,
  trackOffline,
};
