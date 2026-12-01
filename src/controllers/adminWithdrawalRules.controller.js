const {ok, fail} = require('../utils/response');
const rules = require('../services/withdrawalRules.service');

async function getRules(req, res) {
  try {
    return ok(res, {rules: rules.getRules()}, 'Withdrawal rules fetched');
  } catch (error) {
    console.error('[admin.withdrawalRules.get]', error);
    return fail(res, 'Failed to load withdrawal rules.', 500);
  }
}

async function updateRules(req, res) {
  try {
    const saved = await rules.updateRules(req.body || {});
    return ok(res, {rules: saved}, 'Withdrawal rules saved');
  } catch (error) {
    console.error('[admin.withdrawalRules.update]', error);
    return fail(res, error.message || 'Failed to save withdrawal rules.', error.status || 500);
  }
}

async function listReceivers(req, res) {
  try {
    const data = await rules.listReceiverStatus(req.query || {});
    return ok(res, data, 'Receiver withdrawal status fetched');
  } catch (error) {
    console.error('[admin.withdrawalRules.list]', error);
    return fail(res, 'Failed to load receiver withdrawal status.', 500);
  }
}

async function receiverDetail(req, res) {
  try {
    const detail = await rules.getReceiverDetail(String(req.params.receiverId || ''));
    if (!detail) return fail(res, 'Receiver not found.', 404);
    return ok(res, detail, 'Receiver withdrawal detail fetched');
  } catch (error) {
    console.error('[admin.withdrawalRules.detail]', error);
    return fail(res, 'Failed to load receiver withdrawal detail.', 500);
  }
}

module.exports = {getRules, updateRules, listReceivers, receiverDetail};
