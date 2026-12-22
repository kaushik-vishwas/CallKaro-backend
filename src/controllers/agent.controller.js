const {ok, fail} = require('../utils/response');
const {issueSessionToken} = require('../middleware/auth');
const agentService = require('../services/agent.service');

async function login(req, res) {
  try {
    const {email, password} = req.body || {};
    if (!email || !password) {
      return fail(res, 'Email and password are required.');
    }
    const result = await agentService.login(email, password);
    if (!result.ok) {
      return fail(res, result.message, 401);
    }
    const token = await issueSessionToken(result.agent, {role: 'agent'});
    return ok(
      res,
      {
        token,
        agent: await agentService.publicAgentHydrated(result.agent),
      },
      'Login successful',
    );
  } catch (error) {
    console.error('[agent.login]', error);
    return fail(res, 'Login failed.', 500);
  }
}

async function callRates(req, res) {
  try {
    const rates = await require('../services/callRates.service').listCallRates();
    return ok(res, {rates}, 'Call rates fetched');
  } catch (error) {
    console.error('[agent.callRates]', error);
    return fail(res, 'Failed to fetch call rates.', 500);
  }
}

async function me(req, res) {
  try {
    const agent = await agentService.findAgentById(req.auth.agentId);
    if (!agent) return fail(res, 'Agent not found.', 404);
    return ok(
      res,
      {agent: await agentService.publicAgentHydrated(agent)},
      'Agent fetched',
    );
  } catch (error) {
    console.error('[agent.me]', error);
    return fail(res, 'Failed to fetch agent.', 500);
  }
}

async function updateProfile(req, res) {
  try {
    const agent = await agentService.updateProfile(req.auth.agentId, req.body || {});
    if (!agent) return fail(res, 'Agent not found.', 404);
    return ok(
      res,
      {agent: await agentService.publicAgentHydrated(agent)},
      'Profile updated',
    );
  } catch (error) {
    console.error('[agent.updateProfile]', error);
    return fail(res, 'Failed to update profile.', 500);
  }
}

// Agents can't change their own password — only an admin can set or
// reset it (Admin → Agents → profile → Reset password).
async function updatePassword(_req, res) {
  return fail(
    res,
    'Your password is managed by the admin. Contact the admin to reset it.',
    403,
  );
}

async function createReceiver(req, res) {
  try {
    const {name, dateOfBirth, gender, asDraft} = req.body || {};
    const result = await agentService.createReceiver(req.auth.agentId, {
      name,
      dateOfBirth,
      gender,
      asDraft: Boolean(asDraft),
    });
    if (!result.ok) return fail(res, result.message, 400);

    return ok(
      res,
      {
        receiver: await agentService.publicReceiverProfile(result.receiver),
        onboardingLink: result.onboardingLink,
      },
      asDraft ? 'Receiver saved as draft' : 'Receiver created',
      201,
    );
  } catch (error) {
    console.error('[agent.createReceiver]', error);
    return fail(res, 'Failed to create receiver.', 500);
  }
}

async function listReceivers(req, res) {
  try {
    const receivers = await agentService.listReceivers(req.auth.agentId, {
      status: req.query.status,
      q: req.query.q,
    });
    return ok(res, {receivers}, 'Receivers fetched');
  } catch (error) {
    console.error('[agent.listReceivers]', error);
    return fail(res, 'Failed to list receivers.', 500);
  }
}

async function listPendingApprovals(req, res) {
  try {
    const pending = await agentService.listPendingApprovals(req.auth.agentId);
    return ok(res, {pending}, 'Pending approvals fetched');
  } catch (error) {
    console.error('[agent.listPendingApprovals]', error);
    return fail(res, 'Failed to list pending approvals.', 500);
  }
}

async function receiverStats(req, res) {
  try {
    const stats = await agentService.getReceiverStats(req.auth.agentId);
    return ok(res, stats, 'Stats fetched');
  } catch (error) {
    console.error('[agent.receiverStats]', error);
    return fail(res, 'Failed to fetch stats.', 500);
  }
}

async function analytics(req, res) {
  try {
    const data = await agentService.getAgentAnalytics(req.auth.agentId);
    return ok(res, {analytics: data}, 'Analytics fetched');
  } catch (error) {
    console.error('[agent.analytics]', error);
    return fail(res, 'Failed to fetch analytics.', 500);
  }
}

async function getReceiver(req, res) {
  try {
    const receiver = await agentService.getReceiverForAgent(
      req.auth.agentId,
      req.params.id,
    );
    if (!receiver) return fail(res, 'Receiver not found.', 404);
    return ok(
      res,
      {receiver: await agentService.publicReceiverProfile(receiver)},
      'Receiver fetched',
    );
  } catch (error) {
    console.error('[agent.getReceiver]', error);
    return fail(res, 'Failed to fetch receiver.', 500);
  }
}

async function getCredentials(req, res) {
  try {
    const result = await agentService.getCredentials(
      req.auth.agentId,
      req.params.id,
    );
    if (!result.ok) return fail(res, result.message, result.status || 400);
    return ok(res, result.data, 'Credentials fetched');
  } catch (error) {
    console.error('[agent.getCredentials]', error);
    return fail(res, 'Failed to fetch credentials.', 500);
  }
}

async function listCredentials(req, res) {
  try {
    const receivers = await agentService.listCredentialReceivers(
      req.auth.agentId,
    );
    return ok(res, {receivers}, 'Credential receivers fetched');
  } catch (error) {
    console.error('[agent.listCredentials]', error);
    return fail(res, 'Failed to list credentials.', 500);
  }
}

async function approveReceiver(req, res) {
  try {
    const result = await agentService.approveByAgent(
      req.auth.agentId,
      req.params.id,
      req.body?.level,
    );
    if (!result.ok) return fail(res, result.message, result.status || 400);
    return ok(
      res,
      {receiver: await agentService.publicReceiverProfile(result.receiver)},
      'Approved. Waiting for admin approval.',
    );
  } catch (error) {
    console.error('[agent.approveReceiver]', error);
    return fail(res, 'Failed to approve receiver.', 500);
  }
}

async function rejectReceiver(req, res) {
  try {
    const result = await agentService.rejectByAgent(
      req.auth.agentId,
      req.params.id,
      req.body?.reason,
    );
    if (!result.ok) return fail(res, result.message, result.status || 400);
    return ok(
      res,
      {receiver: await agentService.publicReceiverProfile(result.receiver)},
      'Receiver rejected',
    );
  } catch (error) {
    console.error('[agent.rejectReceiver]', error);
    return fail(res, 'Failed to reject receiver.', 500);
  }
}

async function submitForReview(req, res) {
  try {
    const result = await agentService.submitForReview(
      req.auth.agentId,
      req.params.id,
      req.body || {},
    );
    if (!result.ok) return fail(res, result.message, result.status || 400);
    return ok(
      res,
      {receiver: await agentService.publicReceiverProfile(result.receiver)},
      'Submitted for review',
    );
  } catch (error) {
    console.error('[agent.submitForReview]', error);
    return fail(res, 'Failed to submit for review.', 500);
  }
}

async function updateProxyProfile(req, res) {
  try {
    const result = await agentService.updateProxyProfile(
      req.auth.agentId,
      req.params.id,
      req.body || {},
    );
    if (!result.ok) return fail(res, result.message, result.status || 400);
    return ok(
      res,
      {receiver: await agentService.publicReceiverProfile(result.receiver)},
      'Proxy profile updated',
    );
  } catch (error) {
    console.error('[agent.updateProxyProfile]', error);
    return fail(res, 'Failed to update proxy profile.', 500);
  }
}

module.exports = {
  login,
  callRates,
  me,
  updateProfile,
  updatePassword,
  createReceiver,
  listReceivers,
  listPendingApprovals,
  receiverStats,
  analytics,
  getReceiver,
  getCredentials,
  listCredentials,
  submitForReview,
  approveReceiver,
  rejectReceiver,
  updateProxyProfile,
};
