const ReceiverOnlineSession = require('../models/ReceiverOnlineSession');

/** Close any open session for this receiver. */
async function closeOnlineSession(receiverId, endedAt = new Date()) {
  if (!receiverId) return;
  await ReceiverOnlineSession.updateMany(
    {receiverId: String(receiverId), endedAt: null},
    {$set: {endedAt: new Date(endedAt)}},
  );
}

/** Start a session (closing a leftover open one first). */
async function openOnlineSession(receiverId, startedAt = new Date()) {
  if (!receiverId) return;
  const at = new Date(startedAt);
  await closeOnlineSession(receiverId, at);
  await ReceiverOnlineSession.create({
    receiverId: String(receiverId),
    startedAt: at,
  });
}

/**
 * Await these (so a quick online→offline toggle can't race), but they
 * never reject: session tracking must never break presence changes.
 */
function trackOnline(receiverId, at) {
  return openOnlineSession(receiverId, at).catch(err =>
    console.warn('[onlineSession.open]', err?.message || err),
  );
}

function trackOffline(receiverId, at) {
  return closeOnlineSession(receiverId, at).catch(err =>
    console.warn('[onlineSession.close]', err?.message || err),
  );
}

module.exports = {
  openOnlineSession,
  closeOnlineSession,
  trackOnline,
  trackOffline,
};
