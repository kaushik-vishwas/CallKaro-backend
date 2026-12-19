// Run with: node --test tests/receiverLoginGate.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../src/services/receiverLoginGate.service');

test('normalizeAgentCode matches the registration rule', () => {
  assert.equal(gate.normalizeAgentCode(' #e2e 1 '), 'E2E1');
  assert.equal(gate.normalizeAgentCode(''), '');
});

test('agentCodeMatches: only the receiver\'s own, active agent', () => {
  const receiver = {agentId: 'a1'};
  assert.equal(gate.agentCodeMatches({id: 'a1', isActive: true}, receiver), true);
  assert.equal(gate.agentCodeMatches({id: 'a2', isActive: true}, receiver), false); // another agent
  assert.equal(gate.agentCodeMatches({id: 'a1', isActive: false}, receiver), false); // inactive
  assert.equal(gate.agentCodeMatches({id: 'a1', isActive: true}, {}), false); // unlinked receiver
  assert.equal(gate.agentCodeMatches(null, receiver), false);
});

test('voicePassed is true only for an explicit passed result', () => {
  assert.equal(gate.voicePassed({status: 'passed'}), true);
  assert.equal(gate.voicePassed({status: 'failed'}), false);
  assert.equal(gate.voicePassed({}), false);
  assert.equal(gate.voicePassed(null), false);
});

test('gateStatus: a receiver linked to an agent never re-enters the agent code', () => {
  assert.deepEqual(gate.gateStatus({agentId: 'a1', loginGate: {}}), {agentCodeDone: true, genderDone: false});
  assert.deepEqual(gate.gateStatus({agentId: 'a1', loginGate: {genderAt: new Date()}}), {agentCodeDone: true, genderDone: true});
});

test('gateStatus: only an unlinked receiver with no recorded agent code must enter it', () => {
  assert.deepEqual(gate.gateStatus({loginGate: {}}), {agentCodeDone: false, genderDone: false});
  assert.deepEqual(gate.gateStatus({loginGate: {agentCodeAt: new Date()}}), {agentCodeDone: true, genderDone: false});
  assert.deepEqual(gate.gateStatus({}), {agentCodeDone: false, genderDone: false});
});
