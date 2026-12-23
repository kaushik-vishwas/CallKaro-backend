/**
 * Self-registration for receivers (female path), Phase 2.
 *
 *   validateAgentCode   read-only check that an agent code is usable.
 *   completeRegistration creates the DRAFT receiver linked to the agent.
 *
 * Authentication: only the registration token issued by /api/auth/register/verify
 * (purpose 'receiver_registration', bound to a phone-verified challenge). No agent
 * credential is accepted here.
 *
 * Atomicity: the profile-limit check and the draft insert run in one transaction.
 * The first write in that transaction touches the agent document, so two concurrent
 * registrations for the same agent conflict on it; the loser retries with a fresh
 * snapshot and sees the updated count. Requires a replica set (Atlas is one).
 */
const mongoose = require('mongoose');
const crypto = require('crypto');
const Agent = require('../models/Agent');
const Receiver = require('../models/Receiver');
const AccountIndex = require('../models/AccountIndex');
const PhoneOtpChallenge = require('../models/PhoneOtpChallenge');
const accountIndex = require('./accountIndex.service');
const registrationToken = require('./registrationToken.service');

class RegistrationError extends Error {
  constructor(message, status = 400, code = 'REGISTRATION_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Trims, uppercases, drops a leading '#' and inner spaces. '#ab 12' -> 'AB12'. */
function normalizeAgentCode(input) {
  return String(input || '')
    .replace(/\s+/g, '')
    .replace(/^#/, '')
    .toUpperCase();
}

/**
 * Same rule as agent.service.createReceiver: the cap applies only when set
 * (null/0/undefined = no cap), and rejected receivers do not count.
 */
function isOverProfileLimit({profileLimit, used}) {
  if (!profileLimit) return false;
  return Number(used) >= Number(profileLimit);
}

/** Pure: the agent is usable only if active. The schema has no expiry field. */
function isAgentUsable(agent) {
  return Boolean(agent) && agent.isActive === true;
}

function defaultDeps() {
  return {
    findAgentByCode: async code => {
      // Stored codes may carry a leading '#'; match either form, case-insensitively.
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return Agent.findOne({agentCode: {$regex: `^#?${escaped}$`, $options: 'i'}}).lean();
    },
    loadChallenge: async id => PhoneOtpChallenge.findById(id).lean(),
    assertAvailable: accountIndex.assertAvailable,
    runInTransaction: async work => {
      const session = await mongoose.startSession();
      try {
        let result;
        await session.withTransaction(async () => {
          result = await work(session);
        });
        return result;
      } finally {
        session.endSession();
      }
    },
    touchAgent: (agentId, session) =>
      Agent.findOneAndUpdate(
        {id: agentId, isActive: true},
        {$set: {updatedAt: new Date()}},
        {session, returnDocument: 'after'},
      ).lean(),
    countUsedSlots: (agentId, session) =>
      Receiver.countDocuments({agentId, status: {$ne: 'rejected'}}).session(session),
    createDraft: (doc, session) => Receiver.create([doc], {session}).then(r => r[0]),
    indexAccount: (row, session) => AccountIndex.create([row], {session}),
    consumeChallenge: (id, session) =>
      PhoneOtpChallenge.updateOne({_id: id, consumedAt: null}, {$set: {consumedAt: new Date()}}, {session}),
    newId: () => crypto.randomUUID(),
    newOnboardingToken: () => crypto.randomBytes(16).toString('hex'),
  };
}

/** Read-only: confirms a code maps to a usable agent. Writes nothing. */
async function validateAgentCode({agentCode, deps = defaultDeps()}) {
  const code = normalizeAgentCode(agentCode);
  if (!code) throw new RegistrationError('Enter the agent code.', 400, 'AGENT_CODE_REQUIRED');
  const agent = await deps.findAgentByCode(code);
  if (!agent) throw new RegistrationError('Agent code not found. Check it and try again.', 404, 'AGENT_CODE_INVALID');
  if (!isAgentUsable(agent)) {
    throw new RegistrationError('This agent code is no longer active.', 403, 'AGENT_CODE_INACTIVE');
  }
  return {agentId: agent.id, agentName: agent.name || 'Your agent'};
}

/**
 * Creates the draft receiver linked to the agent. The registration token is the
 * only credential accepted. Every rejection is an explicit RegistrationError.
 */
async function completeRegistration({token, agentCode, deps = defaultDeps()}) {
  const payload = registrationToken.verifyRegistrationToken(token);
  if (!payload) {
    throw new RegistrationError('Your registration has expired. Start again.', 401, 'REGISTRATION_TOKEN_INVALID');
  }

  const challenge = await deps.loadChallenge(payload.challengeId);
  const pending = challenge?.pending || {};
  if (
    !challenge ||
    challenge.purpose !== 'register' ||
    pending.gender !== 'female' ||
    !challenge.verifiedAt ||
    challenge.consumedAt
  ) {
    throw new RegistrationError('Your registration has expired. Start again.', 401, 'REGISTRATION_TOKEN_INVALID');
  }

  const code = normalizeAgentCode(agentCode);
  if (!code) throw new RegistrationError('Enter the agent code.', 400, 'AGENT_CODE_REQUIRED');
  const agent = await deps.findAgentByCode(code);
  if (!agent) throw new RegistrationError('Agent code not found. Check it and try again.', 404, 'AGENT_CODE_INVALID');
  if (!isAgentUsable(agent)) {
    throw new RegistrationError('This agent code is no longer active.', 403, 'AGENT_CODE_INACTIVE');
  }

  // Details from the sign-up form (carried in the token). Older tokens fall back to the challenge.
  const details = payload.details || {};
  const email = String(details.email || pending.email || '').toLowerCase();

  // Cheap pre-check for a clear message; the index below is the authoritative guard.
  try {
    await deps.assertAvailable({email, phone: challenge.phone});
  } catch (error) {
    if (error instanceof accountIndex.AccountConflictError) {
      throw new RegistrationError(error.message, 409, 'ACCOUNT_CONFLICT');
    }
    throw error;
  }

  const receiverId = deps.newId();
  try {
    const receiver = await deps.runInTransaction(async session => {
      // Write first: takes the agent document as the conflict point for this transaction.
      const locked = await deps.touchAgent(agent.id, session);
      if (!locked) {
        throw new RegistrationError('This agent code is no longer active.', 403, 'AGENT_CODE_INACTIVE');
      }
      const used = await deps.countUsedSlots(agent.id, session);
      if (isOverProfileLimit({profileLimit: agent.profileLimit, used})) {
        throw new RegistrationError(
          `This agent has reached the profile limit (${agent.profileLimit}). Contact your agent.`,
          409,
          'AGENT_PROFILE_LIMIT',
        );
      }

      const draft = await deps.createDraft(
        {
          id: receiverId,
          agentId: agent.id,
          gender: 'female',
          level: 1,
          status: 'draft',
          onboardingToken: deps.newOnboardingToken(),
          ...(details.name ? {name: details.name} : {}),
          age: details.age,
          ...(details.dateOfBirth ? {dateOfBirth: new Date(`${details.dateOfBirth}T00:00:00Z`)} : {}),
          loginEmail: email,
          passwordHash: pending.passwordHash,
          mustChangePassword: false,
          phone: challenge.phone,
          phoneVerifiedAt: challenge.verifiedAt,
          // The agent code was just checked here, so the login gate starts at the voice check.
          loginGate: {agentCodeAt: new Date()},
        },
        session,
      );
      await deps.indexAccount({role: 'receiver', refId: receiverId, email, phone: challenge.phone}, session);
      await deps.consumeChallenge(challenge._id, session);
      return draft;
    });
    return {receiver, agentName: agent.name || 'Your agent'};
  } catch (error) {
    if (error instanceof RegistrationError) throw error;
    if (error?.code === 11000) {
      throw new RegistrationError('An account already exists with this email or mobile number.', 409, 'ACCOUNT_CONFLICT');
    }
    throw error;
  }
}

module.exports = {
  RegistrationError,
  normalizeAgentCode,
  isOverProfileLimit,
  isAgentUsable,
  validateAgentCode,
  completeRegistration,
  defaultDeps,
};
