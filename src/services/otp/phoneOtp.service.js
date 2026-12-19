/**
 * Mobile OTP orchestration: send/verify with cooldown, rate limits and attempt
 * lockout. Provider is chosen by config (PHONE_OTP_PROVIDER); the 'dev' provider
 * is refused in production.
 */
const {config} = require('../../config');
const PhoneOtpChallenge = require('../../models/PhoneOtpChallenge');
const mc = require('./messageCentral.client');
const policy = require('./policy');

const HOUR_MS = 60 * 60 * 1000;
const TEST_PROVIDER = 'testlist';
const BYPASS_PROVIDER = 'bypass';
const PURGE_AFTER_MS = 2 * HOUR_MS;

class PhoneOtpError extends Error {
  constructor(message, status = 400, code = 'OTP_ERROR', extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Pure: which provider to use. Throws on an unknown or unsafe choice. */
function selectProvider({provider, nodeEnv}) {
  if (provider === 'messagecentral') return 'messagecentral';
  if (provider === 'dev') {
    if (nodeEnv === 'production') {
      throw new PhoneOtpError('Phone verification is not configured.', 503, 'OTP_NOT_CONFIGURED');
    }
    return 'dev';
  }
  throw new PhoneOtpError('Phone verification is not configured.', 503, 'OTP_NOT_CONFIGURED');
}

let overrideProvider = null;

/** Test-only: replace the provider. */
function _setProviderForTests(p) {
  overrideProvider = p;
}

function activeProvider() {
  if (overrideProvider) return overrideProvider;
  const name = selectProvider({
    provider: config.phoneOtp.provider,
    nodeEnv: process.env.NODE_ENV,
  });
  if (name === 'dev') {
    return {
      name,
      async send() {
        return {verificationId: '', codeHash: policy.hashCode(config.devOtp, config.jwtSecret)};
      },
      async validate({challenge, code}) {
        const ok = policy.devCodeAccepted({
          acceptAny: config.phoneOtp.devAcceptAny,
          nodeEnv: process.env.NODE_ENV,
          suppliedHash: policy.hashCode(code, config.jwtSecret),
          expectedHash: challenge.codeHash,
        });
        return ok ? {ok: true} : {ok: false, reason: 'wrong'};
      },
    };
  }
  return {
    name,
    async send({mobile}) {
      const verificationId = await mc.sendOtp({mobile});
      return {verificationId, codeHash: ''};
    },
    async validate({challenge, code}) {
      return mc.validateOtp({verificationId: challenge.verificationId, code});
    },
  };
}

/** Sends an OTP and records the challenge. Returns timing info for the client. */
async function start({mobile, purpose, ip = '', pending = null, now = Date.now()}) {
  const cfg = config.phoneOtp;

  // The cooldown protects an OTP that is still waiting to be entered. A code that was
  // already used (e.g. an earlier login) does not hold up a new one.
  const last = await PhoneOtpChallenge.findOne({phone: mobile, purpose})
    .sort({createdAt: -1})
    .select('createdAt expiresAt verifiedAt consumedAt')
    .lean();
  const outstanding = Boolean(last) && !last.consumedAt && !last.verifiedAt && !policy.isExpired(last.expiresAt, now);
  const wait = outstanding ? policy.resendWaitSeconds(last.createdAt, now, cfg.resendCooldownSeconds) : 0;
  if (wait > 0) {
    throw new PhoneOtpError('Please wait before requesting another OTP.', 429, 'OTP_COOLDOWN', {
      retryAfterSeconds: wait,
    });
  }

  const since = new Date(now - HOUR_MS);
  if (ip) {
    const ipSends = await PhoneOtpChallenge.countDocuments({ip, createdAt: {$gte: since}});
    if (ipSends >= cfg.maxSendsPerIpPerHour) {
      throw new PhoneOtpError('Too many OTP requests from this network. Try again later.', 429, 'OTP_RATE_LIMITED');
    }
  }

  const isTestNumber = cfg.testCode !== '' && cfg.testNumbers.includes(String(mobile).replace(/\D/g, ''));
  const useBypass = cfg.bypass;
  const provider = useBypass ? {name: BYPASS_PROVIDER} : isTestNumber ? {name: TEST_PROVIDER} : activeProvider();
  let sent;
  try {
    sent = useBypass
      ? {verificationId: '', codeHash: ''}
      : isTestNumber
        ? {verificationId: '', codeHash: policy.hashCode(cfg.testCode, config.jwtSecret)}
        : await provider.send({mobile});
  } catch (error) {
    throw new PhoneOtpError(
      error?.code === 'OTP_NOT_CONFIGURED' ? 'Phone verification is not configured.' : 'We could not send the OTP. Please try again.',
      error?.code === 'OTP_NOT_CONFIGURED' ? 503 : 502,
      error?.code || 'OTP_PROVIDER_ERROR',
    );
  }

  await PhoneOtpChallenge.create({
    phone: mobile,
    purpose,
    provider: provider.name,
    verificationId: sent.verificationId,
    codeHash: sent.codeHash,
    attempts: 0,
    expiresAt: new Date(now + cfg.ttlMinutes * 60 * 1000),
    ip,
    pending,
    purgeAt: new Date(now + PURGE_AFTER_MS),
  });

  return {
    expiresInMinutes: cfg.ttlMinutes,
    resendAfterSeconds: cfg.resendCooldownSeconds,
    maskedMobile: policy.maskMobile(mobile),
  };
}

/**
 * Verifies the code for the latest open challenge. On success returns the
 * challenge (with its pending data) and marks it verified. Does not consume it:
 * the caller consumes it once the dependent action succeeds.
 */
async function verify({mobile, purpose, code, now = Date.now()}) {
  const cfg = config.phoneOtp;
  if (!policy.isWellFormedCode(code)) {
    throw new PhoneOtpError('Enter the OTP you received.', 400, 'OTP_FORMAT');
  }

  const challenge = await PhoneOtpChallenge.findOne({phone: mobile, purpose, consumedAt: null})
    .sort({createdAt: -1});
  if (!challenge) {
    throw new PhoneOtpError('Request an OTP first.', 400, 'OTP_NOT_REQUESTED');
  }
  if (policy.isExpired(challenge.expiresAt, now)) {
    throw new PhoneOtpError('This OTP has expired. Request a new one.', 410, 'OTP_EXPIRED');
  }

  const since = new Date(now - HOUR_MS);
  const failures = await PhoneOtpChallenge.aggregate([
    {$match: {phone: mobile, purpose, createdAt: {$gte: since}}},
    {$group: {_id: null, total: {$sum: '$attempts'}}},
  ]);
  if (policy.isLockedOut(failures[0]?.total || 0, cfg.maxAttempts)) {
    throw new PhoneOtpError('Too many wrong attempts. Try again later.', 429, 'OTP_LOCKED');
  }

  let result;
  try {
    if (challenge.provider === BYPASS_PROVIDER && config.phoneOtp.bypass) {
      result = {ok: true};
    } else if (challenge.provider === TEST_PROVIDER) {
      result = {ok: policy.sameHash(policy.hashCode(String(code).trim(), config.jwtSecret), challenge.codeHash)};
    } else {
      result = await activeProvider().validate({challenge, code: String(code).trim()});
    }
  } catch {
    throw new PhoneOtpError('We could not verify the OTP. Please try again.', 502, 'OTP_PROVIDER_ERROR');
  }

  if (result.ok) {
    challenge.verifiedAt = new Date(now);
    await challenge.save();
    return challenge;
  }
  if (result.reason === 'expired') {
    throw new PhoneOtpError('This OTP has expired. Request a new one.', 410, 'OTP_EXPIRED');
  }
  if (result.reason === 'already_verified') {
    throw new PhoneOtpError('This OTP was already used. Request a new one.', 409, 'OTP_USED');
  }

  await PhoneOtpChallenge.updateOne({_id: challenge._id}, {$inc: {attempts: 1}});
  const left = Math.max(0, cfg.maxAttempts - ((failures[0]?.total || 0) + 1));
  throw new PhoneOtpError(`Incorrect OTP. ${left} attempt(s) left.`, 400, 'OTP_WRONG', {attemptsLeft: left});
}

/** Marks a verified challenge as used so it cannot be reused. */
async function consume(challengeId, now = Date.now()) {
  await PhoneOtpChallenge.updateOne({_id: challengeId, consumedAt: null}, {$set: {consumedAt: new Date(now)}});
}

module.exports = {
  PhoneOtpError,
  selectProvider,
  start,
  verify,
  consume,
  _setProviderForTests,
};
