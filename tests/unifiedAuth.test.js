// Run with: node --test tests/
// No database and no network: the Message Central client gets a fake fetch.
process.env.JWT_SECRET = 'unit-test-secret';
process.env.MESSAGE_CENTRAL_CUSTOMER_ID = 'test-customer';
process.env.MESSAGE_CENTRAL_KEY = 'test-key';
process.env.MESSAGE_CENTRAL_BASE_URL = 'https://otp.test.invalid';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const {config} = require('../src/config');
const policy = require('../src/services/otp/policy');
const phoneOtp = require('../src/services/otp/phoneOtp.service');
const mc = require('../src/services/otp/messageCentral.client');
const registrationToken = require('../src/services/registrationToken.service');
const {rejectForeignRole, requireRole} = require('../src/middleware/roleGuard');
const accountIndex = require('../src/services/accountIndex.service');

// ---------- helpers ----------
function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}
function bearer(payload) {
  return {authorization: `Bearer ${jwt.sign(payload, config.jwtSecret)}`};
}
function jsonResponse(status, body) {
  return {ok: status >= 200 && status < 300, status, json: async () => body};
}

// ---------- mobile normalisation ----------
test('normalizeIndianMobile accepts common Indian formats', () => {
  assert.equal(policy.normalizeIndianMobile('9876543210'), '9876543210');
  assert.equal(policy.normalizeIndianMobile('+91 98765 43210'), '9876543210');
  assert.equal(policy.normalizeIndianMobile('919876543210'), '9876543210');
  assert.equal(policy.normalizeIndianMobile('09876543210'), '9876543210');
});

test('normalizeIndianMobile rejects invalid numbers', () => {
  assert.equal(policy.normalizeIndianMobile('1234567890'), null); // must start 6-9
  assert.equal(policy.normalizeIndianMobile('98765'), null);
  assert.equal(policy.normalizeIndianMobile(''), null);
  assert.equal(policy.normalizeIndianMobile(undefined), null);
});

test('maskMobile hides the middle digits', () => {
  assert.equal(policy.maskMobile('9876543210'), '98******10');
  assert.equal(policy.maskMobile('123'), '');
});

// ---------- cooldown, expiry, lockout, code shape ----------
test('resendWaitSeconds enforces the cooldown', () => {
  const now = Date.now();
  assert.equal(policy.resendWaitSeconds(new Date(now - 30_000), now, 60), 30);
  assert.equal(policy.resendWaitSeconds(new Date(now - 61_000), now, 60), 0);
  assert.equal(policy.resendWaitSeconds(null, now, 60), 0);
});

test('isExpired and isLockedOut use the given limits', () => {
  const now = Date.now();
  assert.equal(policy.isExpired(new Date(now - 1), now), true);
  assert.equal(policy.isExpired(new Date(now + 60_000), now), false);
  assert.equal(policy.isLockedOut(4, 5), false);
  assert.equal(policy.isLockedOut(5, 5), true);
});

test('isWellFormedCode allows 4-8 digits only', () => {
  assert.equal(policy.isWellFormedCode('123456'), true);
  assert.equal(policy.isWellFormedCode('1234'), true);
  assert.equal(policy.isWellFormedCode('12a456'), false);
  assert.equal(policy.isWellFormedCode('123'), false);
  assert.equal(policy.isWellFormedCode('123456789'), false);
});

test('hashCode is keyed and sameHash compares safely', () => {
  const h = policy.hashCode('1234', 'k1');
  assert.equal(policy.sameHash(h, policy.hashCode('1234', 'k1')), true);
  assert.equal(policy.sameHash(h, policy.hashCode('1234', 'k2')), false); // different key
  assert.equal(policy.sameHash(h, policy.hashCode('9999', 'k1')), false);
  assert.equal(policy.sameHash(h, 'short'), false);
  assert.notEqual(h, '1234'); // never the plain code
});

// ---------- provider selection (safety) ----------
test('dev provider is refused in production', () => {
  assert.throws(() => phoneOtp.selectProvider({provider: 'dev', nodeEnv: 'production'}), {
    code: 'OTP_NOT_CONFIGURED',
    status: 503,
  });
});

test('dev provider is allowed outside production', () => {
  assert.equal(phoneOtp.selectProvider({provider: 'dev', nodeEnv: 'development'}), 'dev');
});

test('messagecentral is selected; unknown providers are refused', () => {
  assert.equal(phoneOtp.selectProvider({provider: 'messagecentral', nodeEnv: 'production'}), 'messagecentral');
  assert.throws(() => phoneOtp.selectProvider({provider: 'msg91', nodeEnv: 'production'}), {
    code: 'OTP_NOT_CONFIGURED',
  });
});

// ---------- Message Central client (fake fetch) ----------
test('Message Central: token is fetched once and cached', async () => {
  mc._resetForTests();
  let calls = 0;
  const fetchImpl = async url => {
    calls += 1;
    assert.match(String(url), /\/auth\/v1\/authentication\/token/);
    return jsonResponse(200, {data: {authToken: 'T-1'}});
  };
  const a = await mc.getAuthToken({fetchImpl});
  const b = await mc.getAuthToken({fetchImpl});
  assert.equal(a, 'T-1');
  assert.equal(b, 'T-1');
  assert.equal(calls, 1);
});

test('Message Central: sendOtp uses v3 with SMS flow and returns verificationId', async () => {
  mc._resetForTests();
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({url: String(url), opts});
    if (String(url).includes('/token')) return jsonResponse(200, {data: {authToken: 'T-2'}});
    return jsonResponse(200, {data: {verificationId: 'VID-9'}});
  };
  const id = await mc.sendOtp({mobile: '9876543210', fetchImpl});
  assert.equal(id, 'VID-9');
  const send = seen.find(s => s.url.includes('/verification/v3/send'));
  assert.equal(send.opts.method, 'POST');
  assert.equal(send.opts.headers.authToken, 'T-2');
  const u = new URL(send.url);
  assert.equal(u.searchParams.get('countryCode'), '91');
  assert.equal(u.searchParams.get('mobileNumber'), '9876543210');
  assert.equal(u.searchParams.get('flowType'), 'SMS');
  assert.equal(u.searchParams.get('otpLength'), '6');
});

test('Message Central: provider errors never expose the key', async () => {
  mc._resetForTests();
  const fetchImpl = async () => jsonResponse(500, {message: 'boom'});
  await assert.rejects(
    () => mc.getAuthToken({fetchImpl}),
    error => {
      assert.equal(error.code, 'OTP_PROVIDER_ERROR');
      assert.equal(String(error.message).includes('test-key'), false);
      return true;
    },
  );
});

test('Message Central: validateOtp maps wrong, expired and success', async () => {
  mc._resetForTests();
  const make = body => async url => {
    if (String(url).includes('/token')) return jsonResponse(200, {data: {authToken: 'T-3'}});
    return jsonResponse(200, body);
  };
  assert.deepEqual(
    await mc.validateOtp({verificationId: 'V', code: '123456', fetchImpl: make({data: {verificationStatus: 'VERIFICATION_COMPLETED'}})}),
    {ok: true},
  );
  assert.deepEqual(
    await mc.validateOtp({verificationId: 'V', code: '000000', fetchImpl: make({responseCode: 702, data: {}})}),
    {ok: false, reason: 'wrong'},
  );
  assert.deepEqual(
    await mc.validateOtp({verificationId: 'V', code: '000000', fetchImpl: make({responseCode: 705, data: {}})}),
    {ok: false, reason: 'expired'},
  );
});

test('Message Central: unknown validate responses are provider errors, not wrong guesses', async () => {
  mc._resetForTests();
  const fetchImpl = async url => (String(url).includes('/token')
    ? jsonResponse(200, {data: {authToken: 'T-4'}})
    : jsonResponse(500, {responseCode: 500}));
  await assert.rejects(() => mc.validateOtp({verificationId: 'V', code: '1', fetchImpl}), {
    code: 'OTP_PROVIDER_ERROR',
  });
});

// ---------- registration token ----------
test('registration token round-trips for its purpose only', () => {
  const token = registrationToken.signRegistrationToken({challengeId: 'abc', phone: '9876543210'});
  const payload = registrationToken.verifyRegistrationToken(token);
  assert.equal(payload.challengeId, 'abc');
  assert.equal(payload.phone, '9876543210');

  const other = jwt.sign({purpose: 'caller_session', challengeId: 'abc'}, config.jwtSecret);
  assert.equal(registrationToken.verifyRegistrationToken(other), null);
  assert.equal(registrationToken.verifyRegistrationToken(token + 'x'), null);
  assert.equal(registrationToken.verifyRegistrationToken(''), null);
});

// ---------- role guard ----------
test('caller token is refused on receiver mount', () => {
  const guard = rejectForeignRole('receiver', ['/login']);
  const req = {path: '/wallet', headers: bearer({sub: 'c1', role: 'caller'})};
  const res = fakeRes();
  let nextCalled = false;
  guard(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('receiver token is refused on caller mount', () => {
  const guard = rejectForeignRole('caller', ['/login']);
  const res = fakeRes();
  let nextCalled = false;
  guard({path: '/get-user', headers: bearer({sub: 'r1', role: 'receiver'})}, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('matching role, legacy token (no role), no token and invalid token pass through', () => {
  const guard = rejectForeignRole('caller', ['/login']);
  const pass = req => {
    let nextCalled = false;
    guard(req, fakeRes(), () => { nextCalled = true; });
    return nextCalled;
  };
  assert.equal(pass({path: '/get-user', headers: bearer({sub: 'c1', role: 'caller'})}), true);
  assert.equal(pass({path: '/get-user', headers: bearer({sub: 'c1'})}), true); // legacy = caller
  assert.equal(pass({path: '/get-user', headers: {}}), true);
  assert.equal(pass({path: '/get-user', headers: {authorization: 'Bearer not-a-jwt'}}), true);
});

test('public paths pass even with the other role token (stale app tokens can still log in)', () => {
  const guard = rejectForeignRole('caller', ['/login', '/signup']);
  let nextCalled = false;
  guard({path: '/login', headers: bearer({sub: 'r1', role: 'receiver'})}, fakeRes(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('prefix public paths match only that prefix', () => {
  const guard = rejectForeignRole('receiver', ['/onboard/']);
  let ok1 = false;
  guard({path: '/onboard/abc123', headers: bearer({sub: 'c1', role: 'caller'})}, fakeRes(), () => { ok1 = true; });
  assert.equal(ok1, true);
  const res = fakeRes();
  guard({path: '/onboardx', headers: bearer({sub: 'c1', role: 'caller'})}, res, () => {});
  assert.equal(res.statusCode, 403);
});

test('requireRole allows only the exact role', () => {
  const check = requireRole('receiver');
  let ok1 = false;
  check({auth: {role: 'receiver'}}, fakeRes(), () => { ok1 = true; });
  assert.equal(ok1, true);
  const res = fakeRes();
  check({auth: {role: 'caller'}}, res, () => {});
  assert.equal(res.statusCode, 403);
  const res2 = fakeRes();
  check({}, res2, () => {});
  assert.equal(res2.statusCode, 403);
});

// ---------- backfill planner (pure) ----------
test('planBackfill: clean data produces rows and no conflicts', () => {
  const plan = accountIndex.planBackfill({
    callers: [{id: 'c1', email: 'A@x.com', phone: '+91 98765 43210'}],
    receivers: [{id: 'r1', loginEmail: 'b@x.com', phone: ''}],
    normalizeMobile: v => policy.normalizeIndianMobile(v),
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.rows[0], {role: 'caller', refId: 'c1', email: 'a@x.com', phone: '9876543210'});
  assert.deepEqual(plan.rows[1], {role: 'receiver', refId: 'r1', email: 'b@x.com', phone: ''});
});

test('planBackfill: same email on a caller and a receiver is a conflict', () => {
  const plan = accountIndex.planBackfill({
    callers: [{id: 'c1', email: 'same@x.com', phone: ''}],
    receivers: [{id: 'r1', loginEmail: 'SAME@x.com', phone: ''}],
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.conflicts[0].type, 'duplicate_email');
});

test('planBackfill: duplicate phone is a conflict; missing receiver email is not', () => {
  const plan = accountIndex.planBackfill({
    callers: [{id: 'c1', email: 'a@x.com', phone: '9876543210'}],
    receivers: [{id: 'r1', loginEmail: '', phone: '+919876543210'}],
    normalizeMobile: v => policy.normalizeIndianMobile(v),
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.conflicts[0].type, 'duplicate_phone');

  const ok = accountIndex.planBackfill({
    callers: [],
    receivers: [{id: 'r2', loginEmail: '', phone: ''}],
  });
  assert.equal(ok.ok, true);
});

// ---------- mobile lookup rate limit ----------
test('phone lookup allows 30 per IP per hour, then refuses; other IPs unaffected', () => {
  const {lookupAllowed} = require('../src/modules/auth/unifiedAuth.controller');
  const t0 = Date.now() + 10_000_000; // far from other tests' state
  for (let i = 0; i < 30; i += 1) assert.equal(lookupAllowed('198.51.100.200', t0), true);
  assert.equal(lookupAllowed('198.51.100.200', t0), false);
  assert.equal(lookupAllowed('198.51.100.201', t0), true);
  assert.equal(lookupAllowed('198.51.100.200', t0 + 60 * 60 * 1000 + 1), true);
});

// ---------- dev OTP bypass ----------
test('devCodeAccepted: correct code always; any code only when dev flag is on and not production', () => {
  const expected = policy.hashCode('123456', 'k');
  const wrong = policy.hashCode('000000', 'k');
  assert.equal(policy.devCodeAccepted({acceptAny: false, nodeEnv: 'development', suppliedHash: wrong, expectedHash: expected}), false);
  assert.equal(policy.devCodeAccepted({acceptAny: false, nodeEnv: 'development', suppliedHash: expected, expectedHash: expected}), true);
  assert.equal(policy.devCodeAccepted({acceptAny: true, nodeEnv: 'development', suppliedHash: wrong, expectedHash: expected}), true);
  // Production ignores the flag entirely
  assert.equal(policy.devCodeAccepted({acceptAny: true, nodeEnv: 'production', suppliedHash: wrong, expectedHash: expected}), false);
});
