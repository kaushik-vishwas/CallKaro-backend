const {ok, fail} = require('../utils/response');
const service = require('../services/adminRechargePacks.service');

function errorStatus(error) {
  return error?.status || 500;
}

async function listRechargePacks(req, res) {
  try {
    const packs = await service.listPacks();
    return ok(res, {packs}, 'Recharge packs fetched');
  } catch (error) {
    console.error('[admin.listRechargePacks]', error);
    return fail(res, 'Failed to fetch recharge packs.', 500);
  }
}

async function createRechargePack(req, res) {
  try {
    const pack = await service.createPack(req.body || {});
    return ok(res, {pack}, 'Recharge pack created', 201);
  } catch (error) {
    console.error('[admin.createRechargePack]', error);
    return fail(res, error.message || 'Failed to create recharge pack.', errorStatus(error));
  }
}

async function updateRechargePack(req, res) {
  try {
    const pack = await service.updatePack(req.params.id, req.body || {});
    if (!pack) return fail(res, 'Recharge pack not found.', 404);
    return ok(res, {pack}, 'Recharge pack updated');
  } catch (error) {
    console.error('[admin.updateRechargePack]', error);
    return fail(res, error.message || 'Failed to update recharge pack.', errorStatus(error));
  }
}

async function deleteRechargePack(req, res) {
  try {
    const deleted = await service.deletePack(req.params.id);
    if (!deleted) return fail(res, 'Recharge pack not found.', 404);
    return ok(res, {id: req.params.id}, 'Recharge pack deleted');
  } catch (error) {
    console.error('[admin.deleteRechargePack]', error);
    return fail(res, 'Failed to delete recharge pack.', 500);
  }
}

module.exports = {
  listRechargePacks,
  createRechargePack,
  updateRechargePack,
  deleteRechargePack,
};
