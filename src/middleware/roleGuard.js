/**
 * Role guards that stop a token from one account type reaching another's routes.
 *
 * rejectForeignRole(expectedRole, publicPaths) is mounted on a whole router
 * (for example /api/caller). If a valid Bearer token is present with a different
 * role, the request is refused with 403. Requests without a token, invalid tokens
 * and allowlisted public paths pass through unchanged, so the route's own auth
 * (and its existing error messages) still apply.
 */
const jwt = require('jsonwebtoken');
const {config} = require('../config');

function isPublicPath(reqPath, publicPaths) {
  return publicPaths.some(p => (p.endsWith('/') ? reqPath.startsWith(p) : reqPath === p));
}

function rejectForeignRole(expectedRole, publicPaths = []) {
  return function roleGuard(req, res, next) {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) return next();
    if (isPublicPath(req.path, publicPaths)) return next();

    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret);
    } catch {
      return next(); // invalid token: the route's own auth returns 401
    }
    // Legacy tokens without a role are caller tokens (matches authRequired).
    const role = payload.role || 'caller';
    if (role !== expectedRole) {
      return res.status(403).json({
        statusCode: 403,
        success: false,
        message: 'This account cannot use this endpoint.',
        errors: [],
      });
    }
    return next();
  };
}

/** Use after authRequired / receiverAuthRequired on a single route. */
function requireRole(expectedRole) {
  return function requireRoleMiddleware(req, res, next) {
    if (req.auth?.role === expectedRole) return next();
    return res.status(403).json({
      statusCode: 403,
      success: false,
      message: 'This account cannot use this endpoint.',
      errors: [],
    });
  };
}

module.exports = {rejectForeignRole, requireRole, isPublicPath};
