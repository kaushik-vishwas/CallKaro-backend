/**
 * Receiver self-registration endpoints (Phase 2). Both require the registration
 * token from /api/auth/register/verify; no agent credential is accepted.
 *
 *   POST /api/receiver/registration/agent-code   {registrationToken, agentCode}  -> validate only
 *   POST /api/receiver/registration/complete     {registrationToken, agentCode}  -> create draft
 */
const {ok, fail} = require('../../utils/response');
const registrationToken = require('../../services/registrationToken.service');
const service = require('../../services/receiverRegistration.service');
const {issueSessionToken} = require('../../middleware/auth');

function sendError(res, error) {
  if (error instanceof service.RegistrationError) {
    return fail(res, error.message, error.status);
  }
  console.error('[receiverRegistration]', error);
  return fail(res, 'Something went wrong. Please try again.', 500);
}

function requireToken(req, res) {
  const token = req.body?.registrationToken;
  if (!registrationToken.verifyRegistrationToken(token)) {
    fail(res, 'Your registration has expired. Start again.', 401);
    return false;
  }
  return true;
}

async function validateCode(req, res) {
  try {
    if (!requireToken(req, res)) return undefined;
    const result = await service.validateAgentCode({agentCode: req.body?.agentCode});
    return ok(res, {agentName: result.agentName}, 'Agent code is valid');
  } catch (error) {
    return sendError(res, error);
  }
}

async function complete(req, res) {
  try {
    if (!requireToken(req, res)) return undefined;
    const {receiver, agentName} = await service.completeRegistration({
      token: req.body?.registrationToken,
      agentCode: req.body?.agentCode,
    });
    const token = await issueSessionToken({id: receiver.id, email: receiver.loginEmail}, {role: 'receiver'});
    return ok(
      res,
      {
        token,
        accessToken: token,
        role: 'receiver',
        status: receiver.status,
        level: receiver.level,
        agentName,
        nextStep: 'onboarding',
      },
      'Registration created',
      201,
    );
  } catch (error) {
    return sendError(res, error);
  }
}

module.exports = {validateCode, complete};
