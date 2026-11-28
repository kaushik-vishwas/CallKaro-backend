const jwt = require('jsonwebtoken');
const {config} = require('../config');
const {fail} = require('../utils/response');

function signToken(user, {role = 'caller'} = {}) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role,
    },
    config.jwtSecret,
    {expiresIn: config.jwtExpiresIn},
  );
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
        .select('isBlocked isSuspended')
        .lean();
      if (!caller) {
        return fail(res, 'Account not found. Please log in again.', 401);
      }
      if (caller.isBlocked || caller.isSuspended) {
        return fail(res, 'Your account is no longer active. Contact support.', 401);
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
    const agent = await Agent.findOne({id: payload.sub}).select('isActive').lean();
    if (!agent || agent.isActive === false) {
      return fail(res, require('../utils/accountMessages').suspendedMessage(), 401);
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

function receiverAuthRequired(req, res, next) {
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
    };
    return next();
  } catch {
    return fail(res, 'Invalid or expired token.', 401);
  }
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
  authRequired,
  agentAuthRequired,
  receiverAuthRequired,
  adminAuthRequired,
  signChallengeToken,
  verifyChallengeToken,
};
