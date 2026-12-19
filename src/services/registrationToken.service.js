/**
 * Short-lived, purpose-scoped token issued after a female (receiver) completes
 * mobile OTP. It proves the phone was verified and points at the challenge.
 * It is NOT a session token: it carries no role, cannot call any API, and is
 * only accepted by the receiver agent-code step (Phase 2).
 */
const jwt = require('jsonwebtoken');
const {config} = require('../config');

const PURPOSE = 'receiver_registration';
const TTL_SECONDS = 30 * 60;

function signRegistrationToken({challengeId, phone}) {
  return jwt.sign({purpose: PURPOSE, challengeId: String(challengeId), phone: String(phone)}, config.jwtSecret, {
    expiresIn: TTL_SECONDS,
  });
}

/** Returns the decoded payload, or null when invalid, expired or for another purpose. */
function verifyRegistrationToken(token) {
  try {
    const payload = jwt.verify(String(token || ''), config.jwtSecret);
    return payload?.purpose === PURPOSE ? payload : null;
  } catch {
    return null;
  }
}

module.exports = {PURPOSE, TTL_SECONDS, signRegistrationToken, verifyRegistrationToken};
