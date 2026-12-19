/**
 * Pure policy helpers for mobile OTP. No I/O, so they are unit-tested directly.
 */
const crypto = require('crypto');

/**
 * Normalises an Indian mobile number to its 10 significant digits.
 * Accepts "+91 98765 43210", "919876543210", "09876543210", "9876543210".
 * Returns null when the input is not a valid Indian mobile number.
 */
function normalizeIndianMobile(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** Unique placeholder email for an OTP-only caller account (no real email is collected). */
function phoneAccountEmail(mobile) {
  return `${mobile}@phone.callkaro.local`;
}

/** Masks a mobile for display: 98******10. */
function maskMobile(mobile) {
  const m = String(mobile || '');
  return m.length === 10 ? `${m.slice(0, 2)}******${m.slice(-2)}` : '';
}

/** Seconds the caller must still wait before another send (0 when allowed). */
function resendWaitSeconds(lastSentAt, now, cooldownSeconds) {
  if (!lastSentAt) return 0;
  const elapsed = Math.floor((now - new Date(lastSentAt).getTime()) / 1000);
  return Math.max(0, cooldownSeconds - elapsed);
}

/** True when the OTP's expiry time has passed. */
function isExpired(expiresAt, now) {
  return now >= new Date(expiresAt).getTime();
}

/** True when failed attempts in the current window have reached the limit. */
function isLockedOut(totalFailedAttempts, maxAttempts) {
  return Number(totalFailedAttempts) >= Number(maxAttempts);
}

/**
 * Keyed hash of a code for the dev provider, so plain OTPs are never stored.
 * Keyed with the JWT secret; never used by the real provider.
 */
function hashCode(code, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(code)).digest('hex');
}

/**
 * Dev provider check. PHONE_OTP_DEV_ACCEPT_ANY lets any code through, for local
 * testing only; it is ignored when NODE_ENV is production.
 */
function devCodeAccepted({acceptAny, nodeEnv, suppliedHash, expectedHash}) {
  if (nodeEnv !== 'production' && acceptAny === true) return true;
  return sameHash(suppliedHash, expectedHash);
}

function sameHash(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Only a 4–8 digit numeric code is ever sent to the provider. */
function isWellFormedCode(code) {
  return /^\d{4,8}$/.test(String(code || '').trim());
}

module.exports = {
  normalizeIndianMobile,
  maskMobile,
  phoneAccountEmail,
  resendWaitSeconds,
  isExpired,
  isLockedOut,
  hashCode,
  sameHash,
  devCodeAccepted,
  isWellFormedCode,
};
