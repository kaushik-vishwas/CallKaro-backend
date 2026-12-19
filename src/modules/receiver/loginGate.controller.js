/**
 * Receiver login gate endpoints. All need a receiver session.
 *   GET  /api/receiver/login-gate               -> which steps are done
 *   POST /api/receiver/login-gate/agent-code    {agentCode}
 *   POST /api/receiver/login-gate/gender        multipart field "file" (audio)
 */
const {ok, fail} = require('../../utils/response');
const Receiver = require('../../models/Receiver');
const gate = require('../../services/receiverLoginGate.service');

function sendFailure(res, result) {
  return fail(res, result.message, result.status || 400);
}

async function status(req, res) {
  try {
    const receiver = await Receiver.findOne({id: req.auth.receiverId}).select('loginGate agentId').lean();
    if (!receiver) return fail(res, 'Account not found.', 404);
    return ok(res, gate.gateStatus(receiver), 'Login gate status');
  } catch (error) {
    console.error('[login-gate.status]', error);
    return fail(res, 'Could not load the login check. Try again.', 500);
  }
}

async function agentCode(req, res) {
  try {
    const result = await gate.submitAgentCode(req.auth.receiverId, req.body?.agentCode);
    if (!result.ok) return sendFailure(res, result);
    return ok(res, {agentName: result.agentName}, 'Agent code confirmed');
  } catch (error) {
    console.error('[login-gate.agentCode]', error);
    return fail(res, 'Could not check the agent code. Try again.', 500);
  }
}

async function gender(req, res) {
  try {
    if (!req.file) return fail(res, 'Record your voice first.', 400);
    const result = await gate.submitGender(req.auth.receiverId, req.file.buffer);
    if (!result.ok) return sendFailure(res, result);
    if (!result.passed) return fail(res, result.message, 422);
    return ok(res, {passed: true}, 'Voice check passed');
  } catch (error) {
    console.error('[login-gate.gender]', error);
    return fail(res, 'Could not run the voice check. Try again.', 500);
  }
}

module.exports = {status, agentCode, gender};
