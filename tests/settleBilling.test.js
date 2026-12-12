// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const {settleCallBilling} = require('../src/services/call.service');

function bill(durationSeconds) {
  const call = {durationSeconds, billedMinutes: 0, coinRatePerMinute: 10};
  const caller = {welcomeTalkMinutes: 0, promoCoins: 0, rewardCoins: 0, coins: 10_000};
  const result = settleCallBilling(call, caller);
  return {ok: result.ok, minutes: call.billedMinutes};
}

test('a started minute is billed in full (4:02 -> 5 min)', () => {
  assert.deepEqual(bill(242), {ok: true, minutes: 5});
});

test('exact minute boundaries are not rounded up', () => {
  assert.deepEqual(bill(240), {ok: true, minutes: 4});
  assert.deepEqual(bill(60), {ok: true, minutes: 1});
});

test('1 second bills 1 minute, 0 seconds bills nothing', () => {
  assert.deepEqual(bill(1), {ok: true, minutes: 1});
  assert.deepEqual(bill(0), {ok: true, minutes: 0});
});
