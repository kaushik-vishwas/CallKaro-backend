// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  billableSecondsAt,
  evaluatePresence,
  RECONNECT_GRACE_MS,
} = require('../src/services/callBilling');

const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const at = s => T0 + s * 1000;

function freshCall() {
  return {
    connectedAt: new Date(T0),
    pausedMs: 0,
    pauseStartedAt: null,
    pauseDetectedAt: null,
    callerSeenAt: null,
    receiverSeenAt: null,
    callerMediaOk: true,
    receiverMediaOk: true,
  };
}

/**
 * Heartbeats every 5s. `caller`/`receiver` are [fromSec, toSec, mediaOk?].
 * Both sides are merged into one time-ordered sequence, as on a live call.
 */
function play(call, {caller, receiver}) {
  const events = [];
  const add = (role, spec) => {
    if (!spec) return;
    const [from, to, mediaOk = true] = spec;
    for (let s = from; s <= to; s += 5) events.push({s, role, mediaOk});
  };
  add('caller', caller);
  add('receiver', receiver);
  events.sort((a, b) => a.s - b.s || (a.role === 'caller' ? -1 : 1));
  for (const e of events) {
    evaluatePresence(call, {role: e.role, nowMs: at(e.s), mediaOk: e.mediaOk});
  }
}

test('billable seconds count from connect, whole seconds', () => {
  const call = freshCall();
  assert.equal(billableSecondsAt(call, at(61)), 61);
  assert.equal(billableSecondsAt(call, at(61.9)), 61);
  assert.equal(billableSecondsAt(call, at(0)), 0);
});

test('healthy heartbeats from both sides never pause the clock', () => {
  const call = freshCall();
  play(call, {caller: [5, 60], receiver: [5, 60]});
  const r = evaluatePresence(call, {role: null, nowMs: at(60)});
  assert.equal(r.paused, false);
  assert.equal(billableSecondsAt(call, at(60)), 60);
});

test('a silent side pauses billing from its last heartbeat', () => {
  const call = freshCall();
  play(call, {caller: [5, 20], receiver: [5, 40]}); // caller goes silent after 20s
  assert.equal(call.pauseStartedAt.getTime(), at(20));
  const r = evaluatePresence(call, {role: null, nowMs: at(40)});
  assert.equal(r.paused, true);
  assert.equal(r.shouldFail, false);
  // Clock frozen at the caller's last heartbeat (20s), not 40s.
  assert.equal(billableSecondsAt(call, at(40)), 20);
  assert.equal(billableSecondsAt(call, at(55)), 20);
});

test('reconnect within grace resumes and excludes the paused time', () => {
  const call = freshCall();
  play(call, {caller: [5, 20], receiver: [5, 48]});
  // Caller back at 50s: paused from 20s to 50s = 30s excluded.
  const r = evaluatePresence(call, {role: 'caller', nowMs: at(50), mediaOk: true});
  assert.equal(r.paused, false);
  assert.equal(call.pausedMs, 30_000);
  assert.equal(billableSecondsAt(call, at(60)), 30);
});

test('no reconnect within the 30s grace fails the call', () => {
  const call = freshCall();
  play(call, {caller: [5, 20], receiver: [5, 40]});
  // Caller went silent at 20s (pause start), so the grace runs from 20s, not from detection.
  assert.equal(call.pauseStartedAt.getTime(), at(20));

  const almost = evaluatePresence(call, {role: 'receiver', nowMs: at(20) + RECONNECT_GRACE_MS - 1000});
  assert.equal(almost.shouldFail, false);

  const late = evaluatePresence(call, {role: 'receiver', nowMs: at(20) + RECONNECT_GRACE_MS});
  assert.equal(late.shouldFail, true);
  // Settlement stops at the pause start, so the outage is not billed.
  assert.equal(billableSecondsAt(call, at(70)), 20);
});

test('lost media reported by the app pauses at the report time', () => {
  const call = freshCall();
  play(call, {caller: [5, 34], receiver: [5, 30]});
  evaluatePresence(call, {role: 'receiver', nowMs: at(30), mediaOk: false});
  assert.equal(call.pauseStartedAt.getTime(), at(30));
  assert.equal(billableSecondsAt(call, at(35)), 30);

  // Media back 4s later, with the caller still beating.
  evaluatePresence(call, {role: 'receiver', nowMs: at(34), mediaOk: true});
  assert.equal(call.pauseStartedAt, null);
  assert.equal(call.pausedMs, 4000);
});

test('repeated sweeps keep the first pause start and detection time', () => {
  const call = freshCall();
  play(call, {caller: [5, 20], receiver: [5, 40]});
  evaluatePresence(call, {role: null, nowMs: at(43)});
  assert.equal(call.pauseStartedAt.getTime(), at(20));
  // With the 8s window the caller is first seen as silent at the receiver's 30s beat.
  assert.equal(call.pauseDetectedAt.getTime(), at(30));
});

// ---- Detection timing, delayed heartbeats, reconnection and permanent loss ----

const {DISCONNECT_AFTER_MS} = require('../src/services/callBilling');

test('a late heartbeat inside the detection window does not pause the clock', () => {
  const call = freshCall();
  // Caller beats at 5s and 12s (a 7s gap, slower than 5s but inside the window).
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  evaluatePresence(call, {role: 'caller', nowMs: at(12)});
  const r = evaluatePresence(call, {role: 'receiver', nowMs: at(12)});
  assert.equal(r.paused, false);
  assert.equal(call.pauseStartedAt, null);
});

test('detection window is 8s: a side silent for longer pauses at its last heartbeat', () => {
  assert.equal(DISCONNECT_AFTER_MS, 8000);
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(10)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(10)});
  // The receiver keeps beating; the caller's last beat was at 10s.
  const r = evaluatePresence(call, {role: 'receiver', nowMs: at(10) + DISCONNECT_AFTER_MS + 1000});
  assert.equal(r.paused, true);
  // Pause starts at the caller's last heartbeat, not at the moment it was noticed.
  assert.equal(call.pauseStartedAt.getTime(), at(10));
});

test('sweep-only detection (no heartbeat from either side) still pauses within one sweep', () => {
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  // Both silent after 5s; the sweep runs at 2s intervals, so detection is within 2s of the window.
  const r = evaluatePresence(call, {role: null, nowMs: at(5) + DISCONNECT_AFTER_MS + 2000});
  assert.equal(r.paused, true);
  assert.equal(call.pauseStartedAt.getTime(), at(5));
});

test('reconnect before the deadline resumes; billing excludes the pause', () => {
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  // Caller silent from 5s; receiver beats at 20s -> paused from 5s.
  evaluatePresence(call, {role: 'receiver', nowMs: at(20)});
  const pauseStart = call.pauseStartedAt.getTime();
  assert.equal(pauseStart, at(5));
  // Caller returns at 25s (before the deadline).
  const back = evaluatePresence(call, {role: 'caller', nowMs: at(25)});
  assert.equal(back.paused, false);
  assert.equal(back.shouldFail, false);
  assert.equal(call.pausedMs, 20_000);
  // Deadline the server publishes = pause start + grace.
  assert.equal(pauseStart + RECONNECT_GRACE_MS, at(5 + RECONNECT_GRACE_MS / 1000));
  // Billable time at 30s: 25s connected minus 20s paused (seconds from connect to 30s = 30 - 20).
  assert.equal(billableSecondsAt(call, at(30)), 10);
});

test('permanent loss: the call fails exactly at the deadline and billing freezes at the drop', () => {
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  // Receiver keeps beating, caller never returns.
  evaluatePresence(call, {role: 'receiver', nowMs: at(20)});
  const before = evaluatePresence(call, {role: 'receiver', nowMs: at(5) + RECONNECT_GRACE_MS - 1000});
  assert.equal(before.shouldFail, false);
  const at30 = evaluatePresence(call, {role: 'receiver', nowMs: at(5) + RECONNECT_GRACE_MS});
  assert.equal(at30.shouldFail, true);
  // Billed only up to the drop: connected at 0s, dropped at 5s -> 5 billable seconds.
  assert.equal(billableSecondsAt(call, at(60)), 5);
});

test('media-lost report pauses immediately, even when heartbeats still arrive', () => {
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  const r = evaluatePresence(call, {role: 'caller', nowMs: at(9), mediaOk: false});
  assert.equal(r.paused, true);
  assert.equal(call.pauseStartedAt.getTime(), at(9));
});

test('audit: a heartbeat gap longer than 8s pauses even on a live but slow connection', () => {
  // Documents the false-pause risk of the 8s window: a late beat of 9s pauses the clock.
  const call = freshCall();
  evaluatePresence(call, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(5)});
  evaluatePresence(call, {role: 'receiver', nowMs: at(9)});
  const r = evaluatePresence(call, {role: 'caller', nowMs: at(14)}); // caller's next beat, 9s after the last
  assert.equal(r.paused, false); // the caller is back, but the receiver's gap was 5s -> not paused
  assert.equal(call.pauseStartedAt, null);
  // Receiver silent for 9s while the caller keeps beating -> the receiver's side pauses.
  const call2 = freshCall();
  evaluatePresence(call2, {role: 'caller', nowMs: at(5)});
  evaluatePresence(call2, {role: 'receiver', nowMs: at(5)});
  evaluatePresence(call2, {role: 'caller', nowMs: at(10)});
  const r2 = evaluatePresence(call2, {role: 'caller', nowMs: at(14)});
  assert.equal(r2.paused, true);
  assert.equal(call2.pauseStartedAt.getTime(), at(5));
});
