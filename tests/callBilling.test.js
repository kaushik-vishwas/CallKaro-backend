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
  play(call, {caller: [5, 20], receiver: [5, 40]});
  // Caller back at 50s: paused from 20s to 50s = 30s excluded.
  const r = evaluatePresence(call, {role: 'caller', nowMs: at(50), mediaOk: true});
  assert.equal(r.paused, false);
  assert.equal(call.pausedMs, 30_000);
  assert.equal(billableSecondsAt(call, at(60)), 30);
});

test('no reconnect within the 15s grace fails the call', () => {
  const call = freshCall();
  play(call, {caller: [5, 20], receiver: [5, 40]});
  // Disconnect noticed at the receiver's 35s beat, so the grace runs from 35s.
  assert.equal(call.pauseDetectedAt.getTime(), at(35));

  const almost = evaluatePresence(call, {role: 'receiver', nowMs: at(35) + RECONNECT_GRACE_MS - 1000});
  assert.equal(almost.shouldFail, false);

  const late = evaluatePresence(call, {role: 'receiver', nowMs: at(35) + RECONNECT_GRACE_MS});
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
  assert.equal(call.pauseDetectedAt.getTime(), at(35));
});
