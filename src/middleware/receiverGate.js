/**
 * Receiver status gating (Phase 2).
 *
 * Only admin-approved receivers ('active') may use the dashboard, earnings,
 * online status and withdrawals. Pending and rejected receivers can still sign
 * in, read their status, finish onboarding and manage their profile, bank and
 * devices. The 403 body includes receiverStatus so the app can route the user.
 *
 * Mount AFTER receiverAuthRequired (it reads req.auth.receiverId).
 */
const Receiver = require('../models/Receiver');
const {fail} = require('../utils/response');

const WAITING_MESSAGES = {
  draft: 'Finish your registration: complete onboarding to continue.',
  pending_onboarding: 'Finish your onboarding to continue.',
  pending_review: 'Your profile is waiting for agent approval.',
  agent_approved: 'Your profile is waiting for admin approval.',
  rejected: 'Your application was not approved. Check the reason in your status.',
  inactive: 'Your account is suspended. Contact support.',
};

/** Pure: decides whether a receiver status may use the dashboard. */
function receiverAccess(status) {
  if (status === 'active') return {allowed: true, message: ''};
  return {allowed: false, message: WAITING_MESSAGES[status] || 'Your account is not active yet.'};
}

async function requireActiveReceiver(req, res, next) {
  try {
    const receiver = await Receiver.findOne({id: req.auth.receiverId}).select('status').lean();
    if (!receiver) {
      return fail(res, 'This account has been deleted.', 401);
    }
    const access = receiverAccess(receiver.status);
    if (access.allowed) return next();
    return res.status(403).json({
      statusCode: 403,
      success: false,
      message: access.message,
      receiverStatus: receiver.status,
      errors: [],
    });
  } catch {
    return fail(res, 'Could not verify your account. Try again.', 500);
  }
}

/**
 * Authenticated onboarding: sets req.params.token to the signed-in receiver's own
 * onboarding token, so the existing onboarding handlers run unchanged. The token
 * never leaves the server through this route.
 */
async function resolveOwnOnboardingToken(req, res, next) {
  try {
    const receiver = await Receiver.findOne({id: req.auth.receiverId}).select('onboardingToken').lean();
    if (!receiver?.onboardingToken) {
      return fail(res, 'Onboarding not found.', 404);
    }
    req.params.token = receiver.onboardingToken;
    return next();
  } catch {
    return fail(res, 'Could not load your onboarding. Try again.', 500);
  }
}

module.exports = {receiverAccess, requireActiveReceiver, resolveOwnOnboardingToken, WAITING_MESSAGES};
