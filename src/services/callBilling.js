/**
 * Pure call-clock rules. The server is the only clock for a call:
 *  - billable seconds = (end - connectedAt - paused time), whole seconds
 *  - a side that stops heartbeating (or reports lost media) pauses billing
 *  - if the pause is not cleared within RECONNECT_GRACE_MS, the call ends
 *
 * No database or I/O here so the rules can be unit-tested directly.
 */

/**
 * A side with no heartbeat for this long is treated as disconnected. Clients beat every 5s,
 * so this allows one late beat (about 3s of jitter) before the pause starts.
 */
const DISCONNECT_AFTER_MS = 8_000;
/**
 * Reconnection grace, counted from when the disconnect was noticed. Long enough for
 * a poor mobile network or a Wi-Fi to mobile switch. Billing is paused during it.
 */
const RECONNECT_GRACE_MS = 90_000;

function toMs(value) {
  if (value == null || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Billable whole seconds for a connected call at `atMs`.
 * While paused the clock stops at the pause start.
 */
function billableSecondsAt(call, atMs) {
  const connectedMs = toMs(call.connectedAt);
  if (connectedMs == null) return 0;
  const pauseStartMs = toMs(call.pauseStartedAt);
  const endMs = pauseStartMs != null ? Math.min(pauseStartMs, atMs) : atMs;
  const pausedMs = Math.max(0, Number(call.pausedMs) || 0);
  return Math.max(0, Math.floor((endMs - connectedMs - pausedMs) / 1000));
}

/**
 * Applies one presence observation to `call` (mutates it).
 * `role` is 'caller' or 'receiver' for a heartbeat, or null for a sweep.
 * `mediaOk` is the client's Agora health: false means media is lost.
 *
 * Returns {paused, shouldFail}. The caller persists the mutated fields.
 */
function evaluatePresence(call, {role = null, nowMs, mediaOk = true}) {
  if (role === 'caller' || role === 'receiver') {
    if (role === 'caller') {
      call.callerSeenAt = new Date(nowMs);
      call.callerMediaOk = mediaOk !== false;
    } else {
      call.receiverSeenAt = new Date(nowMs);
      call.receiverMediaOk = mediaOk !== false;
    }
  }

  const connectedMs = toMs(call.connectedAt);
  const sides = [
    {
      seen: toMs(call.callerSeenAt) ?? connectedMs,
      ok: call.callerMediaOk !== false,
    },
    {
      seen: toMs(call.receiverSeenAt) ?? connectedMs,
      ok: call.receiverMediaOk !== false,
    },
  ];

  const downStarts = [];
  for (const side of sides) {
    if (side.seen == null) continue;
    const stale = nowMs - side.seen > DISCONNECT_AFTER_MS;
    if (stale) downStarts.push(side.seen);
    else if (!side.ok) downStarts.push(nowMs);
  }

  const paused = toMs(call.pauseStartedAt) != null;
  if (downStarts.length > 0 && !paused) {
    call.pauseStartedAt = new Date(Math.min(...downStarts));
    call.pauseDetectedAt = new Date(nowMs);
  } else if (downStarts.length === 0 && paused) {
    const pauseStartMs = toMs(call.pauseStartedAt);
    call.pausedMs =
      Math.max(0, Number(call.pausedMs) || 0) + Math.max(0, nowMs - pauseStartMs);
    call.pauseStartedAt = null;
    call.pauseDetectedAt = null;
  }

  // The grace runs from when the connection actually dropped (pause start), so the
  // poor side's own 30s timer and the server's end land on the same moment.
  const stillPaused = toMs(call.pauseStartedAt) != null;
  const pauseStartMs = toMs(call.pauseStartedAt);
  const shouldFail =
    stillPaused && pauseStartMs != null && nowMs - pauseStartMs >= RECONNECT_GRACE_MS;
  return {paused: stillPaused, shouldFail};
}

module.exports = {
  DISCONNECT_AFTER_MS,
  RECONNECT_GRACE_MS,
  billableSecondsAt,
  evaluatePresence,
};
