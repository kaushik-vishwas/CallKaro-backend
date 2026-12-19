// Run with: node --test tests/receiverPhase2.test.js
// Status gating and app-facing onboarding. Over real HTTP against the wired app,
// with Receiver lookups and the two services stubbed in memory (no database).
process.env.JWT_SECRET = 'unit-test-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const jwt = require('jsonwebtoken');
const B = path.join(__dirname, '..', 'src');
const {config} = require(path.join(B, 'config'));
const {receiverAccess, WAITING_MESSAGES} = require(path.join(B, 'middleware', 'receiverGate'));
const Receiver = require(path.join(B, 'models', 'Receiver'));
const receiverService = require(path.join(B, 'services', 'receiver.service'));
const withdrawalService = require(path.join(B, 'services', 'withdrawal.service'));
const {createApp} = require(path.join(B, 'app'));

// ---------- pure gating decision ----------
test('receiverAccess: only active receivers are allowed', () => {
  assert.equal(receiverAccess('active').allowed, true);
  for (const status of ['draft', 'pending_onboarding', 'pending_review', 'agent_approved', 'rejected', 'inactive']) {
    const access = receiverAccess(status);
    assert.equal(access.allowed, false, status);
    assert.equal(access.message, WAITING_MESSAGES[status], status);
    assert.ok(access.message.length > 0, status);
  }
  assert.equal(receiverAccess('something_new').allowed, false);
});

// ---------- HTTP with stubs ----------
let currentReceiver = null; // what Receiver.findOne returns for the signed-in receiver
Receiver.findOne = () => ({
  select() {
    return {lean: async () => (currentReceiver ? {...currentReceiver} : null)};
  },
});
withdrawalService.getWalletSummary = async () => ({ok: true, wallet: {balance: 0}});
receiverService.getOnboarding = async token => {
  receiverService.__lastToken = token;
  return {ok: true, receiver: {onboardingToken: token}};
};
receiverService.publicOnboardingReceiver = async () => ({status: 'draft'});

const app = createApp();
const server = app.listen(0);
const base = () => `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function receiverToken() {
  return `Bearer ${jwt.sign({sub: 'r-1', role: 'receiver', sid: undefined}, config.jwtSecret)}`;
}
function callerToken() {
  return `Bearer ${jwt.sign({sub: 'c-1', role: 'caller'}, config.jwtSecret)}`;
}
async function call(method, p, token) {
  const headers = {'content-type': 'application/json'};
  if (token) headers.authorization = token;
  const res = await fetch(base() + p, {method, headers, body: method === 'GET' ? undefined : '{}'});
  const body = await res.json().catch(() => ({}));
  return {status: res.status, body};
}

test('pending receiver is refused the wallet with their status', async () => {
  currentReceiver = {id: 'r-1', status: 'pending_review', onboardingToken: 'tok-1'};
  const res = await call('GET', '/api/receiver/wallet', receiverToken());
  assert.equal(res.status, 403);
  assert.equal(res.body.receiverStatus, 'pending_review');
  assert.equal(res.body.message, WAITING_MESSAGES.pending_review);
});

test('pending receiver is refused online status and analytics', async () => {
  currentReceiver = {id: 'r-1', status: 'agent_approved', onboardingToken: 'tok-1'};
  const online = await call('PATCH', '/api/receiver/online', receiverToken());
  const analytics = await call('GET', '/api/receiver/analytics', receiverToken());
  assert.equal(online.status, 403);
  assert.equal(analytics.status, 403);
});

test('active receiver passes the gate to the wallet handler', async () => {
  currentReceiver = {id: 'r-1', status: 'active', onboardingToken: 'tok-1'};
  const res = await call('GET', '/api/receiver/wallet', receiverToken());
  assert.notEqual(res.status, 403);
  assert.equal(res.status, 200);
});

test('pending receiver can still read onboarding status (not gated)', async () => {
  currentReceiver = {id: 'r-1', status: 'draft', onboardingToken: 'tok-own'};
  const res = await call('GET', '/api/receiver/onboarding', receiverToken());
  assert.equal(res.status, 200);
});

test('app onboarding uses the signed-in receiver\'s own token, never one from the request', async () => {
  currentReceiver = {id: 'r-1', status: 'draft', onboardingToken: 'tok-own'};
  receiverService.__lastToken = undefined;
  // A forged token in the body or query must be ignored.
  const res = await call('GET', '/api/receiver/onboarding?token=forged', receiverToken());
  assert.equal(res.status, 200);
  assert.equal(receiverService.__lastToken, 'tok-own');
});

test('caller token is refused on app onboarding by the role guard', async () => {
  const res = await call('GET', '/api/receiver/onboarding', callerToken());
  assert.equal(res.status, 403);
});

test('registration paths are reachable without a receiver token (allowlisted)', async () => {
  // A caller bearer must not be refused by the guard on these public paths.
  const res = await call('POST', '/api/receiver/registration/complete', callerToken());
  assert.equal(res.status, 401); // the controller's own registration-token check, not a 403
});

test('legacy receiver public onboarding link is still reachable', async () => {
  const res = await call('GET', '/api/receiver/onboard/abc', null);
  assert.notEqual(res.status, 403);
});
