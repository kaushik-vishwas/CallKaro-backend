const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const {config} = require('../config');
const {fail} = require('../utils/response');
const {isReceiverLockedOut, receiverLockoutMessage} = require('../utils/receiverAccess');


function signToken(user, {role = 'caller', sid = null} = {}) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role,
      ...(sid ? {sid} : {}),
    },
    config.jwtSecret,
    {expiresIn: config.jwtExpiresIn},
  );
}

const SIGNED_OUT_ELSEWHERE =
  'You were signed out because this account signed in on another device.';

const SESSION_MODELS = {
  caller: () => require('../models/Caller'),
  receiver: () => require('../models/Receiver'),
  agent: () => require('../models/Agent'),
};

/**
 * Starts the account's session and returns its token. Only one session is
 * allowed per account: the new login replaces the old token and closes the old
 * device's realtime connection, so that app signs out.
 * singleSession: false (shared quick-login accounts) skips this.
 */
async function issueSessionToken(user, {role = 'caller', singleSession = true} = {}) {
  if (!singleSession) {
    return signToken(user, {role});
  }
  const sid = crypto.randomUUID();
  const Model = SESSION_MODELS[role]?.();
  if (Model) {
    await Model.updateOne({id: user.id}, {$set: {activeSessionId: sid}});
  }
  if (role === 'caller' || role === 'receiver') {
    try {
      const {getIo} = require('../realtime/io');
      getIo()?.in(`${role}:${user.id}`).disconnectSockets(true);
    } catch {
      /* realtime is optional */
    }
  }
  return signToken(user, {role, sid});
}

async function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return fail(res, 'Unauthorized. Token required.', 401);
  }

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }

  req.auth = {
    userId: payload.sub,
    email: payload.email,
    role: payload.role || 'caller',
  };

  // Callers: a deleted, blocked or suspended account loses access on its next
  // request, even with an old token. 401 makes the app sign the user out.
  if (req.auth.role === 'caller') {
    try {
      const Caller = require('../models/Caller');
      const caller = await Caller.findOne({id: payload.sub})
        .select('isBlocked isSuspended deletedAt activeSessionId')
        .lean();
      if (!caller) {
        return fail(res, 'Account not found. Please log in again.', 401);
      }
      if (caller.deletedAt) {
        return fail(res, 'This account has been deleted.', 401);
      }
      if (caller.activeSessionId && payload.sid !== caller.activeSessionId) {
        return fail(res, SIGNED_OUT_ELSEWHERE, 401);
      }
      if (caller.isBlocked) {
        return fail(res, 'Your account has been blocked. Contact support.', 401);
      }
      if (caller.isSuspended) {
        return fail(res, 'Your account has been suspended. Contact support.', 401);
      }
    } catch {
      return fail(res, 'Could not verify your account. Try again.', 500);
    }
  }
  return next();
}

async function agentAuthRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return fail(res, 'Unauthorized. Token required.', 401);
  }

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }
  if (payload.role !== 'agent') {
    return fail(res, 'Agent access required.', 403);
  }

  // Suspended agents lose access on their next request, even with an old token.
  // 401 makes the agent panel clear its session and show the login screen.
  try {
    const Agent = require('../models/Agent');
    const agent = await Agent.findOne({id: payload.sub}).select('isActive activeSessionId').lean();
    if (!agent || agent.isActive === false) {
      return fail(res, require('../utils/accountMessages').suspendedMessage(), 401);
    }
    if (agent.activeSessionId && payload.sid !== agent.activeSessionId) {
      return fail(res, SIGNED_OUT_ELSEWHERE, 401);
    }
  } catch {
    return fail(res, 'Could not verify your account. Try again.', 500);
  }

  req.auth = {
    agentId: payload.sub,
    email: payload.email,
    role: 'agent',
  };
  return next();
}

async function receiverAuthRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return fail(res, 'Unauthorized. Token required.', 401);
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret);
    if (payload.role !== 'receiver') {
      return fail(res, 'Receiver access required.', 403);
    }
    req.auth = {
      receiverId: payload.sub,
      email: payload.email,
      role: 'receiver',
      sid: payload.sid,
    };
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }

  // Deleted receivers lose access on their next request, even with an old token.
  try {
    const Receiver = require('../models/Receiver');
    const receiver = await Receiver.findOne({id: req.auth.receiverId})
      .select('deletedAt activeSessionId status blockedAt')
      .lean();
    if (!receiver || receiver.deletedAt) {
      return fail(res, 'This account has been deleted.', 401);
    }
    // Suspended or blocked receivers lose access on their next request (401 signs the app out).
    if (isReceiverLockedOut(receiver)) {
      return fail(res, receiverLockoutMessage(receiver), 401);
    }
    if (receiver.activeSessionId && req.auth.sid !== receiver.activeSessionId) {
      return fail(res, SIGNED_OUT_ELSEWHERE, 401);
    }
  } catch {
    return fail(res, 'Could not verify your account. Try again.', 500);
  }
  return next();
}

function adminAuthRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return fail(res, 'Unauthorized. Token required.', 401);
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret);
    if (payload.role !== 'admin') {
      return fail(res, 'Admin access required.', 403);
    }
    req.auth = {
      adminId: payload.sub,
      email: payload.email,
      role: 'admin',
    };
    return next();
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }
}

function signChallengeToken(admin) {
  return jwt.sign(
    {
      sub: admin.id,
      email: admin.email,
      role: 'admin-challenge',
      purpose: 'admin-2fa',
    },
    config.jwtSecret,
    {expiresIn: '10m'},
  );
}

function verifyChallengeToken(token) {
  const payload = jwt.verify(token, config.jwtSecret);
  if (payload.role !== 'admin-challenge' || payload.purpose !== 'admin-2fa') {
    throw new Error('Invalid challenge token');
  }
  return payload;
}

module.exports = {
  signToken,
  issueSessionToken,
  authRequired,
  agentAuthRequired,
  receiverAuthRequired,
  adminAuthRequired,
  signChallengeToken,
  verifyChallengeToken,
};
