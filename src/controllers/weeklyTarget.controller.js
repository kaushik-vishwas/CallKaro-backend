const {ok, fail} = require('../utils/response');
const service = require('../services/weeklyTarget.service');

function errorStatus(error) {
  return error?.status || 500;
}

async function listTargets(req, res) {
  try {
    const targets = await service.listTargets();
    return ok(res, {targets}, 'Weekly targets fetched');
  } catch (error) {
    console.error('[admin.listWeeklyTargets]', error);
    return fail(res, 'Failed to fetch weekly targets.', 500);
  }
}

async function createTarget(req, res) {
  try {
    const target = await service.createTarget(req.body || {});
    return ok(res, {target}, 'Weekly target created', 201);
  } catch (error) {
    console.error('[admin.createWeeklyTarget]', error);
    return fail(res, error.message || 'Failed to create weekly target.', errorStatus(error));
  }
}

async function updateTarget(req, res) {
  try {
    const target = await service.updateTarget(req.params.id, req.body || {});
    if (!target) return fail(res, 'Weekly target not found.', 404);
    return ok(res, {target}, 'Weekly target updated');
  } catch (error) {
    console.error('[admin.updateWeeklyTarget]', error);
    return fail(res, error.message || 'Failed to update weekly target.', errorStatus(error));
  }
}

async function getReport(req, res) {
  try {
    const report = await service.getTargetReport(req.params.id);
    if (!report) return fail(res, 'Weekly target not found.', 404);
    return ok(res, report, 'Weekly target report fetched');
  } catch (error) {
    console.error('[admin.weeklyTargetReport]', error);
    return fail(res, 'Failed to build weekly target report.', 500);
  }
}

async function settle(req, res) {
  try {
    const result = await service.settleDueTargets();
    return ok(res, result, 'Weekly target settlement run');
  } catch (error) {
    console.error('[admin.settleWeeklyTargets]', error);
    return fail(res, 'Failed to settle weekly targets.', 500);
  }
}

async function receiverView(req, res) {
  try {
    const view = await service.getReceiverView(req.auth.receiverId);
    return ok(res, view, 'Weekly targets fetched');
  } catch (error) {
    console.error('[receiver.weeklyTarget]', error);
    return fail(res, 'Failed to fetch weekly targets.', 500);
  }
}

module.exports = {
  listTargets,
  createTarget,
  updateTarget,
  getReport,
  settle,
  receiverView,
};
