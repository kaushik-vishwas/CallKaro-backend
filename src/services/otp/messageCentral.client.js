/**
 * Message Central (VerifyNow v3) client for SMS OTP.
 *
 * Configuration is read from env via config.phoneOtp.messageCentral:
 *   MESSAGE_CENTRAL_CUSTOMER_ID, MESSAGE_CENTRAL_KEY,
 *   MESSAGE_CENTRAL_BASE_URL, MESSAGE_CENTRAL_COUNTRY_CODE, MESSAGE_CENTRAL_OTP_LENGTH.
 *
 * Secrets are never logged or returned. The auth token is cached in memory only.
 * `fetchImpl` is injectable so tests run without network access.
 */
const {config} = require('../../config');

const TOKEN_CACHE_MS = 50 * 60 * 1000; // conservative: provider token lifetime is not documented

let cachedToken = {value: '', expiresAt: 0};

class ProviderError extends Error {
  constructor(message, code = 'OTP_PROVIDER_ERROR') {
    super(message);
    this.code = code;
  }
}

function settings() {
  return config.phoneOtp.messageCentral;
}

function assertConfigured() {
  const s = settings();
  if (!s.customerId || !s.key) {
    throw new ProviderError('Phone verification is not configured.', 'OTP_NOT_CONFIGURED');
  }
}

function url(path, params = {}) {
  const u = new URL(path, settings().baseUrl);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u;
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Drops the cached token so the next call fetches a fresh one. */
function invalidateToken() {
  cachedToken = {value: '', expiresAt: 0};
}

async function getAuthToken({fetchImpl = fetch, now = Date.now()} = {}) {
  assertConfigured();
  if (cachedToken.value && cachedToken.expiresAt > now) return cachedToken.value;

  const s = settings();
  const res = await fetchImpl(
    url('/auth/v1/authentication/token', {customerId: s.customerId, key: s.key}),
    {method: 'GET', headers: {accept: '*/*'}},
  );
  const body = await readJson(res);
  const token = body?.data?.authToken || body?.authToken || '';
  if (!res.ok || !token) {
    throw new ProviderError('Could not reach phone verification service.');
  }
  cachedToken = {value: token, expiresAt: now + TOKEN_CACHE_MS};
  return token;
}

/**
 * Sends an SMS OTP. Returns the provider's verificationId.
 * @param {{mobile: string, fetchImpl?: typeof fetch}} args mobile = 10 digits, no country code
 */
async function sendOtp({mobile, fetchImpl = fetch}) {
  const s = settings();
  const token = await getAuthToken({fetchImpl});
  const res = await fetchImpl(
    url('/verification/v3/send', {
      countryCode: s.countryCode,
      mobileNumber: mobile,
      flowType: 'SMS',
      otpLength: s.otpLength,
    }),
    {method: 'POST', headers: {accept: '*/*', authToken: token}},
  );
  if (res.status === 401 || res.status === 403) invalidateToken();
  const body = await readJson(res);
  const verificationId = body?.data?.verificationId;
  if (!res.ok || !verificationId) {
    throw new ProviderError('We could not send the OTP. Please try again.');
  }
  return String(verificationId);
}

/**
 * Checks a code the user typed.
 * Returns {ok: true} when verified, {ok: false, reason} for a wrong or expired code.
 * Throws ProviderError for anything unexpected.
 */
async function validateOtp({verificationId, code, fetchImpl = fetch}) {
  const token = await getAuthToken({fetchImpl});
  const res = await fetchImpl(url('/verification/v3/validateOtp', {verificationId, code}), {
    method: 'GET',
    headers: {accept: '*/*', authToken: token},
  });
  if (res.status === 401 || res.status === 403) invalidateToken();
  const body = await readJson(res);
  if (res.ok && body?.data?.verificationStatus === 'VERIFICATION_COMPLETED') {
    return {ok: true};
  }
  const providerCode = String(body?.responseCode ?? body?.data?.responseCode ?? '');
  if (providerCode === '702') return {ok: false, reason: 'wrong'};
  if (providerCode === '705') return {ok: false, reason: 'expired'};
  if (providerCode === '703') return {ok: false, reason: 'already_verified'};
  if (providerCode === '700') return {ok: false, reason: 'wrong'};
  throw new ProviderError('Could not verify the OTP. Please try again.');
}

/** Test helper: clears the in-memory token cache. */
function _resetForTests() {
  invalidateToken();
}

module.exports = {ProviderError, getAuthToken, sendOtp, validateOtp, _resetForTests};
