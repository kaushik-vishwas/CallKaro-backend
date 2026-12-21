/**
 * Receiver login gate: after each login the receiver must (1) enter the code of
 * their own agent and (2) pass a voice gender check before the home screen opens.
 * State is kept on the receiver (loginGate) and cleared at every login.
 */
const {config} = require('../config');
const Agent = require('../models/Agent');
const Receiver = require('../models/Receiver');

/** Trims, drops '#' and spaces, uppercases. Same rule as the registration step. */
function normalizeAgentCode(input) {
  return String(input || '').replace(/\s+/g, '').replace(/^#/, '').toUpperCase();
}

/** Pure: the code belongs to an active agent AND that agent is this receiver's agent. */
function agentCodeMatches(agent, receiver) {
  return Boolean(agent && agent.isActive === true && receiver && receiver.agentId && agent.id === receiver.agentId);
}

/** Pure: the voice check passes only on an explicit 'passed' result (or the dev bypass). */
function voicePassed(result) {
  return Boolean(result && result.status === 'passed');
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The agent code is asked once, when the account is created (sign-up links the agent).
 * A receiver already linked to an agent does not enter it again at login.
 */
function gateStatus(receiver) {
  const gate = receiver?.loginGate || {};
  return {
    agentCodeDone: Boolean(receiver?.agentId) || Boolean(gate.agentCodeAt),
    genderDone: Boolean(gate.genderAt),
  };
}

async function submitAgentCode(receiverId, rawCode) {
  const code = normalizeAgentCode(rawCode);
  if (!code) return {ok: false, status: 400, message: 'Enter your agent code.'};

  const receiver = await Receiver.findOne({id: receiverId}).select('agentId').lean();
  if (!receiver) return {ok: false, status: 404, message: 'Account not found.'};

  const agent = await Agent.findOne({agentCode: {$regex: `^#?${escapeRegex(code)}$`, $options: 'i'}}).lean();
  if (!agent) return {ok: false, status: 404, message: 'Agent code not found. Check it and try again.'};
  if (!agent.isActive) return {ok: false, status: 403, message: 'This agent code is no longer active.'};
  if (!agentCodeMatches(agent, receiver)) {
    return {ok: false, status: 403, message: 'This code does not belong to your agent.'};
  }

  await Receiver.updateOne({id: receiverId}, {$set: {'loginGate.agentCodeAt': new Date()}});
  return {ok: true, agentName: agent.name || 'Your agent'};
}

/**
 * Voice gender check on a short recording. Reuses the onboarding classifier, so
 * the same provider and settings apply. ONBOARDING_VOICE_BYPASS skips it (testing only).
 */
async function submitGender(receiverId, audioBuffer) {
  const receiver = await Receiver.findOne({id: receiverId}).select('gender').lean();
  if (!receiver) return {ok: false, status: 404, message: 'Account not found.'};

  let passed;
  if (config.onboardingVoiceBypass) {
    console.warn('[login-gate] ONBOARDING_VOICE_BYPASS=true — voice check SKIPPED (testing only).');
    passed = true;
  } else {
    const voice = require('./audioVerification.service');
    if (!voice.isConfigured()) {
      return {ok: false, status: 503, message: 'Voice check is not set up on the server yet. Try again later.'};
    }
    let result;
    try {
      result = await voice.evaluateVoice({declaredGender: receiver.gender, audioBuffer});
    } catch (error) {
      console.error('[login-gate.gender]', error?.message || error);
      return {ok: false, status: 503, message: 'Voice check is temporarily unavailable. Try again in a moment.'};
    }
    passed = voicePassed(result);
  }

  if (!passed) {
    return {ok: true, passed: false, message: 'The voice check did not match your profile. Speak clearly and try again.'};
  }
  // The same voice check counts for onboarding, so a receiver is not asked for it twice.
  const now = new Date();
  await Receiver.updateOne(
    {id: receiverId},
    {
      $set: {
        'loginGate.genderAt': now,
        audioVerification: {status: 'passed', reason: 'Voice check passed at login', checkedAt: now, source: 'login_gate'},
      },
    },
  );
  return {ok: true, passed: true};
}

module.exports = {
  normalizeAgentCode,
  agentCodeMatches,
  voicePassed,
  gateStatus,
  submitAgentCode,
  submitGender,
};
