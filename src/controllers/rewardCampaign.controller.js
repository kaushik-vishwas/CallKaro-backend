const {ok, fail} = require('../utils/response');
const service = require('../services/rewardCampaign.service');

function errorStatus(error) {
  return error?.statusCode || error?.status || 500;
}

// ---------------------------------------------------------------------------
// Caller
// ---------------------------------------------------------------------------

async function callerCampaigns(req, res) {
  try {
    const data = await service.getCallerCampaigns(req.auth.userId);
    return ok(res, data, 'Reward campaigns loaded');
  } catch (error) {
    console.error('[caller.campaigns]', error);
    return fail(res, 'Failed to load reward campaigns.', 500);
  }
}

async function claimCallerCampaign(req, res) {
  try {
    const result = await service.claimCampaignDay(req.auth.userId, req.params.id);
    return ok(res, result, `Day ${result.day} reward claimed: ${result.coins} coins`);
  } catch (error) {
    if (errorStatus(error) >= 500) console.error('[caller.claimCampaign]', error);
    return fail(res, error.message || 'Could not claim reward.', errorStatus(error));
  }
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

async function adminListCampaigns(req, res) {
  try {
    const campaigns = await service.listCampaigns();
    const summary = await service.promoSummary();
    return ok(res, {campaigns, summary}, 'Campaigns fetched');
  } catch (error) {
    console.error('[admin.listCampaigns]', error);
    return fail(res, 'Failed to fetch campaigns.', 500);
  }
}

async function adminCreateCampaign(req, res) {
  try {
    const campaign = await service.createCampaign(req.body || {});
    return ok(res, {campaign}, 'Campaign created', 201);
  } catch (error) {
    if (errorStatus(error) >= 500) console.error('[admin.createCampaign]', error);
    return fail(res, error.message || 'Failed to create campaign.', errorStatus(error));
  }
}

async function adminUpdateCampaign(req, res) {
  try {
    const campaign = await service.updateCampaign(req.params.id, req.body || {});
    if (!campaign) return fail(res, 'Campaign not found.', 404);
    return ok(res, {campaign}, 'Campaign updated');
  } catch (error) {
    if (errorStatus(error) >= 500) console.error('[admin.updateCampaign]', error);
    return fail(res, error.message || 'Failed to update campaign.', errorStatus(error));
  }
}

async function adminCampaignReport(req, res) {
  try {
    const report = await service.campaignReport(req.params.id, req.query || {});
    if (!report) return fail(res, 'Campaign not found.', 404);
    return ok(res, report, 'Campaign report fetched');
  } catch (error) {
    console.error('[admin.campaignReport]', error);
    return fail(res, 'Failed to fetch campaign report.', 500);
  }
}

async function adminCallerHistory(req, res) {
  try {
    const history = await service.callerCampaignHistory(req.params.id, req.params.callerId);
    if (!history) return fail(res, 'Campaign not found.', 404);
    return ok(res, {history}, 'Caller reward history fetched');
  } catch (error) {
    console.error('[admin.callerCampaignHistory]', error);
    return fail(res, 'Failed to fetch caller history.', 500);
  }
}

module.exports = {
  callerCampaigns,
  claimCallerCampaign,
  adminListCampaigns,
  adminCreateCampaign,
  adminUpdateCampaign,
  adminCampaignReport,
  adminCallerHistory,
};
