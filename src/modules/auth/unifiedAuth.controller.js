/**
 * Unified auth: one entry point for callers and receivers.
 *
 *   POST /api/auth/login             email + password -> routes to the existing caller or receiver login
 *   POST /api/auth/register/start    gender + mobile + email + password -> sends SMS OTP
 *   POST /api/auth/register/verify   mobile + OTP -> Male: account created; Female: registration token
 *   POST /api/auth/phone/start       (signed in) verify a mobile number for an existing account
 *   POST /api/auth/phone/verify      (signed in) confirm the OTP and save the verified mobile
 *
 * Existing /api/caller/* and /api/receiver/* login and onboarding are untouched.
 */
const crypto = require('crypto');
const {generateCallerName} = require('../../utils/callerName');
const {parseDateOfBirth} = require('../../utils/dateOfBirth');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {config} = require('../../config');
const {ok, fail} = require('../../utils/response');
const Caller = require('../../models/Caller');
const Receiver = require('../../models/Receiver');
const AccountIndex = require('../../models/AccountIndex');
const PhoneOtpChallenge = require('../../models/PhoneOtpChallenge');
const accountIndex = require('../../services/accountIndex.service');
const phoneOtp = require('../../services/otp/phoneOtp.service');
const policy = require('../../services/otp/policy');
const registrationToken = require('../../services/registrationToken.service');
const callerService = require('../../services/caller.service');
const callerController = require('../../controllers/caller.controller');
const receiverController = require('../../controllers/receiver.controller');
const {issueSessionToken, authRequired, receiverAuthRequired} = require('../../middleware/auth');
const receiverService = require('../../services/receiver.service');
const {isReceiverLockedOut, receiverLockoutMessage} = require('../../utils/receiverAccess');

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ''));
}

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || '');
}

function sendError(res, error) {
  if (error instanceof phoneOtp.PhoneOtpError) {
    const body = {statusCode: error.status, success: false, message: error.message, errors: []};
    if (error.retryAfterSeconds) body.retryAfterSeconds = error.retryAfterSeconds;
    if (error.attemptsLeft !== undefined) body.attemptsLeft = error.attemptsLeft;
    return res.status(error.status).json(body);
  }
  if (error instanceof accountIndex.AccountConflictError) {
    return fail(res, error.message, 409);
  }
  if (error?.code === 11000) {
    return fail(res, 'An account already exists with this email or mobile number.', 409);
  }
  console.error('[unifiedAuth]', error);
  return fail(res, 'Something went wrong. Please try again.', 500);
}

/**
 * Resolves the role an email belongs to. Uses the AccountIndex first, then falls
 * back to the legacy collections so accounts work before the backfill runs.
 * Returns 'caller' | 'receiver' | 'both' | null.
 */
async function resolveRole(email) {
  const e = String(email || '').trim().toLowerCase();
  const indexed = await accountIndex.findByEmail(e);
  if (indexed) return indexed.role;

  const [caller, receiver] = await Promise.all([
    Caller.findOne({email: e}).select('_id').lean(),
    Receiver.findOne({loginEmail: e}).select('_id').lean(),
  ]);
  if (caller && receiver) return 'both';
  if (caller) return 'caller';
  if (receiver) return 'receiver';
  return null;
}

/** POST /api/auth/login: delegates to the existing login for the account's role. */
async function login(req, res) {
  try {
    const {email, password} = req.body || {};
    if (!isValidEmail(email) || !password) {
      return fail(res, 'Email and password are required.');
    }
    const role = await resolveRole(email);
    if (role === 'caller') return callerController.login(req, res);
    if (role === 'receiver') return receiverController.login(req, res);
    if (role === 'both') {
      return fail(res, 'This email is linked to two accounts. Contact support.', 409);
    }
    return fail(res, 'Invalid email or password.', 401);
  } catch (error) {
    return sendError(res, error);
  }
}

/** POST /api/auth/register/start {gender, phone}: sends the sign-up OTP. No email or password. */
async function registerStart(req, res) {
  try {
    const g = String(req.body?.gender || '').trim().toLowerCase();
    if (g !== 'male' && g !== 'female') {
      return fail(res, 'Select Male or Female to continue.');
    }
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');

    await accountIndex.assertAvailable({phone: mobile});
    const sent = await phoneOtp.start({
      mobile,
      purpose: 'register',
      ip: clientIp(req),
      pending: {gender: g},
    });
    return ok(
      res,
      {
        ...sent,
        role: g === 'male' ? 'caller' : 'receiver',
        nextStep: g === 'male' ? 'caller_dashboard' : 'agent_code',
      },
      'OTP sent',
      201,
    );
  } catch (error) {
    return sendError(res, error);
  }
}

/** POST /api/auth/register/verify */
async function registerVerify(req, res) {
  try {
    const {phone, otp} = req.body || {};
    const mobile = policy.normalizeIndianMobile(phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');

    // Sign-up details (receiver: name, email, date of birth) are checked here and saved only when the account is created.
    const hasDetails = Boolean(req.body?.name || req.body?.email || req.body?.dateOfBirth);
    const details = {
      name: String(req.body?.name || '').trim(),
      email: String(req.body?.email || '').trim().toLowerCase(),
      age: null,
      dateOfBirth: null,
    };
    if (hasDetails) {
      if (details.name.length < 2) return fail(res, 'Enter your full name.', 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) return fail(res, 'Enter a valid email address.', 400);
      const dob = parseDateOfBirth(req.body?.dateOfBirth);
      if (!dob.ok) return fail(res, dob.message, 400);
      details.age = dob.age;
      details.dateOfBirth = dob.dateOfBirth;
    }

    const challenge = await phoneOtp.verify({mobile, purpose: 'register', code: otp});
    const pending = challenge.pending || {};

    if (pending.gender === 'male') {
      // OTP-only account: no email or password. The email is a unique placeholder
      // derived from the number, and the password hash is random, so password login
      // cannot be used for it. Sign-in is by mobile OTP.
      const placeholderEmail = policy.phoneAccountEmail(mobile);
      await accountIndex.assertAvailable({email: placeholderEmail, phone: mobile});
      const id = crypto.randomUUID();
      const caller = await Caller.create({
        id,
        email: placeholderEmail,
        name: generateCallerName(),
        phone: mobile,
        phoneVerifiedAt: new Date(),
        gender: 'male',
        passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
        coins: 0,
        isVerified: true,
      });
      try {
        await accountIndex.registerAccount({role: 'caller', refId: caller.id, email: caller.email, phone: mobile});
      } catch (error) {
        await Caller.deleteOne({id: caller.id});
        throw error;
      }
      await phoneOtp.consume(challenge._id);
      const token = await issueSessionToken(caller, {role: 'caller'});
      return ok(
        res,
        {token, accessToken: token, user: callerService.publicUser(caller), role: 'caller'},
        'Account created',
        201,
      );
    }

    if (pending.gender === 'female') {
      // Phase 1 stops here: the receiver record needs an agent code (Phase 2).
      if (!hasDetails) return fail(res, 'Enter your name, email and date of birth to continue.', 400);
      await accountIndex.assertAvailable({email: details.email, phone: mobile});
      const token = registrationToken.signRegistrationToken({
        challengeId: challenge._id,
        phone: mobile,
        details: {name: details.name, email: details.email, age: details.age, dateOfBirth: details.dateOfBirth},
      });
      return ok(res, {
        role: 'receiver',
        nextStep: 'agent_code',
        registrationToken: token,
        registrationTokenExpiresInMinutes: Math.round(registrationToken.TTL_SECONDS / 60),
      }, 'Mobile verified');
    }

    return fail(res, 'This registration has expired. Please start again.', 400);
  } catch (error) {
    return sendError(res, error);
  }
}

/**
 * Accepts either a caller or a receiver token and sets req.auth to the
 * right shape. Other roles (admin, agent) are refused.
 */
function unifiedAuthRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return fail(res, 'Unauthorized. Token required.', 401);
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }
  const role = payload.role || 'caller';
  if (role === 'receiver') return receiverAuthRequired(req, res, next);
  if (role === 'caller') return authRequired(req, res, next);
  return fail(res, 'Unauthorized.', 401);
}

function accountOf(req) {
  if (req.auth?.role === 'receiver') return {role: 'receiver', id: req.auth.receiverId};
  return {role: 'caller', id: req.auth.userId};
}

/** POST /api/auth/phone/start (signed in) */
async function phoneStart(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    const {role, id} = accountOf(req);

    const current = role === 'receiver'
      ? await Receiver.findOne({id}).select('phone phoneVerifiedAt').lean()
      : await Caller.findOne({id}).select('phone phoneVerifiedAt').lean();
    if (!current) return fail(res, 'Account not found.', 404);
    if (current.phone === mobile && current.phoneVerifiedAt) {
      return ok(res, {alreadyVerified: true, maskedMobile: policy.maskMobile(mobile)}, 'Mobile already verified');
    }

    await accountIndex.assertAvailable({phone: mobile});
    const sent = await phoneOtp.start({
      mobile,
      purpose: 'verify-phone',
      ip: clientIp(req),
      pending: {role, userId: id},
    });
    return ok(res, sent, 'OTP sent', 201);
  } catch (error) {
    return sendError(res, error);
  }
}

/** POST /api/auth/phone/verify (signed in) */
async function phoneVerify(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    const {role, id} = accountOf(req);

    const challenge = await phoneOtp.verify({mobile, purpose: 'verify-phone', code: req.body?.otp});
    const pending = challenge.pending || {};
    if (pending.role !== role || pending.userId !== id) {
      return fail(res, 'This OTP was not requested for this account.', 403);
    }

    const account = role === 'receiver'
      ? await Receiver.findOne({id}).select('loginEmail').lean()
      : await Caller.findOne({id}).select('email').lean();
    if (!account) return fail(res, 'Account not found.', 404);
    const email = role === 'receiver' ? account.loginEmail : account.email;

    // Write the index FIRST: its unique phone key rejects a number another account
    // took since the OTP was sent. Only then update the account document.
    const indexed = await AccountIndex.findOne({role, refId: id});
    if (indexed) {
      indexed.phone = mobile;
      await indexed.save();
    } else {
      await accountIndex.registerAccount({role, refId: id, email, phone: mobile});
    }

    const verifiedAt = new Date();
    if (role === 'receiver') {
      await Receiver.updateOne({id}, {$set: {phone: mobile, phoneVerifiedAt: verifiedAt}});
    } else {
      await Caller.updateOne({id}, {$set: {phone: mobile, phoneVerifiedAt: verifiedAt}});
    }

    await phoneOtp.consume(challenge._id);
    return ok(res, {phoneVerified: true, maskedMobile: policy.maskMobile(mobile)}, 'Mobile verified');
  } catch (error) {
    return sendError(res, error);
  }
}

/**
 * Per-IP limit for the mobile lookup. The lookup reveals whether a number is
 * registered, so it is capped. In-memory: resets on restart.
 */
const LOOKUP_LIMIT = 30;
const LOOKUP_WINDOW_MS = 60 * 60 * 1000;
const lookupHits = new Map();

function lookupAllowed(ip, now = Date.now()) {
  const entry = lookupHits.get(ip);
  if (!entry || entry.resetAt <= now) {
    lookupHits.set(ip, {count: 1, resetAt: now + LOOKUP_WINDOW_MS});
    return true;
  }
  if (entry.count >= LOOKUP_LIMIT) return false;
  entry.count += 1;
  return true;
}

/**
 * POST /api/auth/phone/lookup {phone} -> {registered}
 * Used by the first screen: a registered number goes to login, a new one to sign-up.
 */
async function phoneLookup(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    if (!lookupAllowed(clientIp(req))) {
      return res.status(429).json({
        statusCode: 429,
        success: false,
        message: 'Too many attempts. Try again later.',
        errors: [],
      });
    }
    const [indexed, caller, receiver] = await Promise.all([
      AccountIndex.findOne({phone: mobile}).select('_id').lean(),
      Caller.findOne({phone: mobile}).select('_id').lean(),
      Receiver.findOne({phone: mobile}).select('_id').lean(),
    ]);
    return ok(res, {registered: Boolean(indexed || caller || receiver)}, 'Lookup complete');
  } catch (error) {
    return sendError(res, error);
  }
}

/** Finds the account that owns a mobile number, checking the index then the legacy fields. */
async function findAccountByPhone(mobile) {
  const indexed = await accountIndex.findByPhone(mobile);
  if (indexed) return {role: indexed.role, refId: indexed.refId};
  const caller = await Caller.findOne({phone: mobile}).select('id').lean();
  if (caller) return {role: 'caller', refId: caller.id};
  const receiver = await Receiver.findOne({phone: mobile}).select('id').lean();
  if (receiver) return {role: 'receiver', refId: receiver.id};
  return null;
}

/** POST /api/auth/login-otp/start {phone}: sends a login OTP to a registered number. */
async function phoneLoginStart(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    const account = await findAccountByPhone(mobile);
    if (!account) return fail(res, 'This mobile number is not registered. Sign up to continue.', 404);
    const sent = await phoneOtp.start({
      mobile,
      purpose: 'login',
      ip: clientIp(req),
      pending: {role: account.role, refId: account.refId},
    });
    return ok(res, sent, 'OTP sent', 201);
  } catch (error) {
    return sendError(res, error);
  }
}

/**
 * POST /api/auth/login-otp/verify {phone, otp}: signs the account in with the OTP.
 * Same blocking rules as the password logins.
 */
async function phoneLoginVerify(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    const challenge = await phoneOtp.verify({mobile, purpose: 'login', code: req.body?.otp});
    const {role, refId} = challenge.pending || {};

    if (role === 'caller') {
      const caller = await Caller.findOne({id: refId});
      if (!caller) return fail(res, 'Account not found.', 404);
      if (caller.deletedAt) return fail(res, 'This account has been deleted.', 403);
      if (caller.isBlocked) return fail(res, 'Your account has been blocked. Contact support.', 403);
      if (caller.isSuspended) return fail(res, 'Your account has been suspended. Contact support.', 403);
      // Callers get a system-generated name (receivers keep their own name).
      if (!String(caller.name || '').trim()) {
        caller.name = generateCallerName();
        await caller.save();
      }
      await phoneOtp.consume(challenge._id);
      const token = await issueSessionToken(caller, {role: 'caller'});
      return ok(res, {token, accessToken: token, user: callerService.publicUser(caller), role: 'caller'}, 'Login successful');
    }

    if (role === 'receiver') {
      const receiver = await Receiver.findOne({id: refId});
      if (!receiver) return fail(res, 'Account not found.', 404);
      if (isReceiverLockedOut(receiver)) return fail(res, receiverLockoutMessage(receiver), 403);
      await phoneOtp.consume(challenge._id);
      const token = await issueSessionToken({id: receiver.id, email: receiver.loginEmail}, {role: 'receiver'});
      const user = await receiverService.publicReceiverAppProfile(receiver);
      return ok(res, {token, accessToken: token, user, role: 'receiver', mustChangePassword: user.mustChangePassword}, 'Login successful');
    }

    return fail(res, 'Account not found.', 404);
  } catch (error) {
    return sendError(res, error);
  }
}

/**
 * POST /api/auth/register/resend {phone}: sends a new OTP for the sign-up already in
 * progress. The details were stored at the first send, so nothing is asked again.
 */
async function registerResend(req, res) {
  try {
    const mobile = policy.normalizeIndianMobile(req.body?.phone);
    if (!mobile) return fail(res, 'Enter a valid 10-digit mobile number.');
    const latest = await PhoneOtpChallenge.findOne({phone: mobile, purpose: 'register', consumedAt: null})
      .sort({createdAt: -1})
      .lean();
    if (!latest || !latest.pending) return fail(res, 'Please start sign-up again.', 404);
    const sent = await phoneOtp.start({
      mobile,
      purpose: 'register',
      ip: clientIp(req),
      pending: latest.pending,
    });
    return ok(
      res,
      {...sent, role: latest.pending.gender === 'male' ? 'caller' : 'receiver'},
      'OTP sent',
      201,
    );
  } catch (error) {
    return sendError(res, error);
  }
}

module.exports = {
  login,
  registerResend,
  phoneLoginStart,
  phoneLoginVerify,
  phoneLookup,
  lookupAllowed,
  registerStart,
  registerVerify,
  phoneStart,
  phoneVerify,
  unifiedAuthRequired,
  resolveRole,
};
