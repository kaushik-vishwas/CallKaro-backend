// Run with: node --test tests/receiverRegistration.test.js
// No database: the transaction, agent, receiver and index stores are in-memory fakes.
// The fake transaction serialises work and rolls back on error, which models the
// behaviour the real transaction must provide. It does NOT prove MongoDB behaviour.
process.env.JWT_SECRET = 'unit-test-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const {config} = require('../src/config');
const svc = require('../src/services/receiverRegistration.service');
const registrationToken = require('../src/services/registrationToken.service');
const accountIndex = require('../src/services/accountIndex.service');

// ---------- pure ----------
test('normalizeAgentCode trims, uppercases, drops # and spaces', () => {
  assert.equal(svc.normalizeAgentCode('  #ab 12 '), 'AB12');
  assert.equal(svc.normalizeAgentCode('ag-01'), 'AG-01');
  assert.equal(svc.normalizeAgentCode(''), '');
});

test('isOverProfileLimit: no cap when unset or 0; otherwise used >= limit', () => {
  assert.equal(svc.isOverProfileLimit({profileLimit: null, used: 999}), false);
  assert.equal(svc.isOverProfileLimit({profileLimit: 0, used: 999}), false);
  assert.equal(svc.isOverProfileLimit({profileLimit: 2, used: 1}), false);
  assert.equal(svc.isOverProfileLimit({profileLimit: 2, used: 2}), true);
});

test('isAgentUsable requires an active agent', () => {
  assert.equal(svc.isAgentUsable({isActive: true}), true);
  assert.equal(svc.isAgentUsable({isActive: false}), false);
  assert.equal(svc.isAgentUsable(null), false);
});

// ---------- in-memory fakes ----------
function makeStore({agents = [], challenges = {}, receivers = [], index = []} = {}) {
  const state = {agents, challenges, receivers, index};
  let lock = Promise.resolve();

  const deps = {
    findAgentByCode: async code => state.agents.find(a => svc.normalizeAgentCode(a.agentCode) === code) || null,
    loadChallenge: async id => (state.challenges[id] ? {...state.challenges[id]} : null),
    assertAvailable: async ({email, phone}) => {
      const taken = state.index.some(r => (email && r.email === email) || (phone && r.phone === phone))
        || state.receivers.some(r => (email && r.loginEmail === email) || (phone && r.phone === phone));
      if (taken) throw new accountIndex.AccountConflictError();
    },
    // Serialised, with rollback on error: each transaction sees the previous one committed.
    runInTransaction: async work => {
      const run = lock.then(async () => {
        const snapshot = {receivers: [...state.receivers], index: [...state.index], challenges: {...state.challenges}};
        try {
          return await work('session');
        } catch (error) {
          state.receivers = snapshot.receivers;
          state.index = snapshot.index;
          state.challenges = snapshot.challenges;
          throw error;
        }
      });
      lock = run.catch(() => {});
      return run;
    },
    touchAgent: async agentId => state.agents.find(a => a.id === agentId && a.isActive) || null,
    countUsedSlots: async agentId =>
      state.receivers.filter(r => r.agentId === agentId && r.status !== 'rejected').length,
    createDraft: async doc => {
      state.receivers.push({...doc, _id: state.receivers.length + 1});
      return state.receivers.at(-1);
    },
    indexAccount: async row => {
      if (state.index.some(r => r.email === row.email || r.phone === row.phone)) {
        const e = new Error('dup');
        e.code = 11000;
        throw e;
      }
      state.index.push(row);
    },
    consumeChallenge: async id => {
      if (state.challenges[id]) state.challenges[id].consumedAt = new Date();
    },
    newId: (() => { let n = 0; return () => `r-${++n}`; })(),
    newOnboardingToken: (() => { let n = 0; return () => `tok-${++n}`; })(),
  };
  return {state, deps};
}

function femaleChallenge(id, overrides = {}) {
  return {
    _id: id,
    phone: '9876543210',
    purpose: 'register',
    verifiedAt: new Date(),
    consumedAt: null,
    pending: {gender: 'female', email: `${id}@example.com`, passwordHash: 'hash'},
    ...overrides,
  };
}

function tokenFor(challengeId, phone = '9876543210') {
  return registrationToken.signRegistrationToken({challengeId, phone});
}

// ---------- agent code validation ----------
test('validateAgentCode: unknown code is rejected', async () => {
  const {deps} = makeStore({agents: [{id: 'a1', agentCode: '#AG1', isActive: true, name: 'Asha'}]});
  await assert.rejects(() => svc.validateAgentCode({agentCode: 'NOPE', deps}), {status: 404, code: 'AGENT_CODE_INVALID'});
});

test('validateAgentCode: inactive agent is rejected', async () => {
  const {deps} = makeStore({agents: [{id: 'a1', agentCode: 'AG1', isActive: false}]});
  await assert.rejects(() => svc.validateAgentCode({agentCode: 'AG1', deps}), {status: 403, code: 'AGENT_CODE_INACTIVE'});
});

test('validateAgentCode: valid code (with # and lowercase) returns the agent name, writes nothing', async () => {
  const store = makeStore({agents: [{id: 'a1', agentCode: '#AG1', isActive: true, name: 'Asha'}]});
  const result = await svc.validateAgentCode({agentCode: ' #ag1 ', deps: store.deps});
  assert.deepEqual(result, {agentId: 'a1', agentName: 'Asha'});
  assert.equal(store.state.receivers.length, 0);
});

test('validateAgentCode: empty code is rejected', async () => {
  const {deps} = makeStore();
  await assert.rejects(() => svc.validateAgentCode({agentCode: '  ', deps}), {code: 'AGENT_CODE_REQUIRED'});
});

// ---------- completion: happy path and token rules ----------
test('completeRegistration creates a draft receiver linked to the agent, level 1, and consumes the challenge', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true, name: 'Asha', profileLimit: null}],
    challenges: {c1: femaleChallenge('c1')},
  });
  const {receiver, agentName} = await svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps});
  assert.equal(agentName, 'Asha');
  assert.equal(receiver.agentId, 'a1');
  assert.equal(receiver.status, 'draft');
  assert.equal(receiver.level, 1);
  assert.equal(receiver.gender, 'female');
  assert.equal(receiver.mustChangePassword, false);
  assert.equal(receiver.phone, '9876543210');
  assert.ok(receiver.onboardingToken);
  assert.equal(receiver.name, undefined); // collected in onboarding, not here
  assert.equal(store.state.challenges.c1.consumedAt instanceof Date, true);
  assert.equal(store.state.index.length, 1);
  assert.equal(store.state.index[0].role, 'receiver');
});

test('completeRegistration refuses a token with another purpose', async () => {
  const store = makeStore({agents: [{id: 'a1', agentCode: 'AG1', isActive: true}], challenges: {c1: femaleChallenge('c1')}});
  const wrong = jwt.sign({purpose: 'caller_session', challengeId: 'c1', phone: '9876543210'}, config.jwtSecret);
  await assert.rejects(() => svc.completeRegistration({token: wrong, agentCode: 'AG1', deps: store.deps}), {status: 401});
});

test('completeRegistration refuses an unverified, already-used or male challenge', async () => {
  const cases = {
    unverified: femaleChallenge('u', {verifiedAt: null}),
    used: femaleChallenge('x', {consumedAt: new Date()}),
    male: femaleChallenge('m', {pending: {gender: 'male', email: 'm@example.com', passwordHash: 'h'}}),
  };
  for (const [name, challenge] of Object.entries(cases)) {
    const store = makeStore({agents: [{id: 'a1', agentCode: 'AG1', isActive: true}], challenges: {[challenge._id]: challenge}});
    await assert.rejects(
      () => svc.completeRegistration({token: tokenFor(challenge._id), agentCode: 'AG1', deps: store.deps}),
      {status: 401, code: 'REGISTRATION_TOKEN_INVALID'},
      `case: ${name}`,
    );
  }
});

test('completeRegistration rejects an invalid agent code and creates nothing', async () => {
  const store = makeStore({agents: [{id: 'a1', agentCode: 'AG1', isActive: true}], challenges: {c1: femaleChallenge('c1')}});
  await assert.rejects(() => svc.completeRegistration({token: tokenFor('c1'), agentCode: 'ZZZ', deps: store.deps}), {status: 404});
  assert.equal(store.state.receivers.length, 0);
  assert.equal(store.state.challenges.c1.consumedAt, null);
});

test('completeRegistration maps an existing email to a 409 conflict', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true}],
    challenges: {c1: femaleChallenge('c1', {pending: {gender: 'female', email: 'taken@example.com', passwordHash: 'h'}})},
    index: [{email: 'taken@example.com', phone: ''}],
  });
  await assert.rejects(
    () => svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps}),
    {status: 409, code: 'ACCOUNT_CONFLICT'},
  );
});

// ---------- profile limit ----------
test('profile limit: over the cap is refused with a clear 409', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true, profileLimit: 1}],
    receivers: [{id: 'old', agentId: 'a1', status: 'active'}],
    challenges: {c1: femaleChallenge('c1')},
  });
  await assert.rejects(
    () => svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps}),
    {status: 409, code: 'AGENT_PROFILE_LIMIT'},
  );
  assert.equal(store.state.receivers.length, 1);
});

test('profile limit: rejected receivers do not count toward the cap', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true, profileLimit: 2}],
    receivers: [
      {id: 'r-old-1', agentId: 'a1', status: 'rejected'},
      {id: 'r-old-2', agentId: 'a1', status: 'rejected'},
      {id: 'r-old-3', agentId: 'a1', status: 'active'},
    ],
    challenges: {c1: femaleChallenge('c1')},
  });
  const {receiver} = await svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps});
  assert.equal(receiver.agentId, 'a1');
});

test('profile limit: unset cap allows registrations', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true, profileLimit: null}],
    receivers: Array.from({length: 50}, (_, i) => ({id: `r${i}`, agentId: 'a1', status: 'active'})),
    challenges: {c1: femaleChallenge('c1')},
  });
  await svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps});
  assert.equal(store.state.receivers.length, 51);
});

test('profile limit: concurrent registrations never exceed the cap', async () => {
  const challenges = {};
  for (let i = 1; i <= 5; i += 1) {
    challenges[`c${i}`] = femaleChallenge(`c${i}`, {phone: `98765432${10 + i}`});
  }
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true, profileLimit: 2}],
    challenges,
  });
  const attempts = Object.keys(challenges).map(id =>
    svc.completeRegistration({token: tokenFor(id, challenges[id].phone), agentCode: 'AG1', deps: store.deps})
      .then(() => 'ok', error => error.code),
  );
  const outcomes = await Promise.all(attempts);
  assert.equal(outcomes.filter(o => o === 'ok').length, 2);
  assert.equal(outcomes.filter(o => o === 'AGENT_PROFILE_LIMIT').length, 3);
  assert.equal(store.state.receivers.filter(r => r.agentId === 'a1').length, 2);
});

test('completeRegistration refuses if the agent is deactivated after the code was checked', async () => {
  const store = makeStore({
    agents: [{id: 'a1', agentCode: 'AG1', isActive: true}],
    challenges: {c1: femaleChallenge('c1')},
  });
  store.deps.touchAgent = async () => null; // agent became inactive before the transaction
  await assert.rejects(
    () => svc.completeRegistration({token: tokenFor('c1'), agentCode: 'AG1', deps: store.deps}),
    {status: 403, code: 'AGENT_CODE_INACTIVE'},
  );
  assert.equal(store.state.receivers.length, 0);
});
