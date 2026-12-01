const {ok, fail} = require('../utils/response');
const service = require('../services/rechargeOffer.service');

function errorStatus(error) {
  return error?.status || error?.statusCode || 500;
}

// ---------------------------------------------------------------------------
// Caller
// ---------------------------------------------------------------------------

async function callerOfferState(req, res) {
  try {
    const state = await service.getCallerOfferState(req.auth.userId);
    return ok(res, state, 'Recharge offers fetched');
  } catch (error) {
    console.error('[caller.rechargeOffers]', error);
    return fail(res, 'Failed to fetch recharge offers.', 500);
  }
}

async function callerCreateOfferOrder(req, res) {
  try {
    const attemptId = String(req.body?.attemptId || '').trim();
    if (!attemptId) {
      return fail(res, 'attemptId is required.', 400);
    }
    const result = await service.createOfferOrder(req.auth.userId, attemptId);
    if (!result.ok) {
      return fail(res, result.message, 409);
    }
    return ok(res, result.data, 'Order created successfully', 201);
  } catch (error) {
    console.error('[caller.createOfferOrder]', error);
    return fail(res, error.message || 'Failed to create order.', 500);
  }
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

async function adminOverview(req, res) {
  try {
    const data = await service.getAdminOverview();
    return ok(res, data, 'Recharge offers fetched');
  } catch (error) {
    console.error('[admin.rechargeOffers.overview]', error);
    return fail(res, 'Failed to load recharge offers.', 500);
  }
}

async function adminUpdateSettings(req, res) {
  try {
    const settings = await service.updateSettings(req.body || {});
    return ok(res, {settings}, 'Recharge offer settings saved');
  } catch (error) {
    console.error('[admin.rechargeOffers.settings]', error);
    return fail(res, error.message || 'Failed to save settings.', errorStatus(error));
  }
}

async function adminCreateOffer(req, res) {
  try {
    const offer = await service.createOffer(req.body || {});
    return ok(res, {offer}, 'Offer added to sequence', 201);
  } catch (error) {
    console.error('[admin.rechargeOffers.create]', error);
    return fail(res, error.message || 'Failed to add offer.', errorStatus(error));
  }
}

async function adminUpdateOffer(req, res) {
  try {
    const offer = await service.updateOffer(req.params.id, req.body || {});
    if (!offer) return fail(res, 'Offer not found.', 404);
    return ok(res, {offer}, 'Offer updated');
  } catch (error) {
    console.error('[admin.rechargeOffers.update]', error);
    return fail(res, error.message || 'Failed to update offer.', errorStatus(error));
  }
}

async function adminDeleteOffer(req, res) {
  try {
    const deleted = await service.deleteOffer(req.params.id);
    if (!deleted) return fail(res, 'Offer not found.', 404);
    return ok(res, {id: req.params.id}, 'Offer removed from sequence');
  } catch (error) {
    console.error('[admin.rechargeOffers.delete]', error);
    return fail(res, 'Failed to remove offer.', 500);
  }
}

async function adminStats(req, res) {
  try {
    const stats = await service.getStats();
    return ok(res, {stats}, 'Recharge offer stats fetched');
  } catch (error) {
    console.error('[admin.rechargeOffers.stats]', error);
    return fail(res, 'Failed to load stats.', 500);
  }
}

async function adminCallers(req, res) {
  try {
    const data = await service.listCallers(req.query || {});
    return ok(res, data, 'Caller offer status fetched');
  } catch (error) {
    console.error('[admin.rechargeOffers.callers]', error);
    return fail(res, 'Failed to load caller offer status.', 500);
  }
}

async function adminCallerHistory(req, res) {
  try {
    const data = await service.getCallerHistory(req.params.callerId);
    return ok(res, data, 'Caller offer history fetched');
  } catch (error) {
    console.error('[admin.rechargeOffers.history]', error);
    return fail(res, 'Failed to load caller offer history.', 500);
  }
}

module.exports = {
  callerOfferState,
  callerCreateOfferOrder,
  adminOverview,
  adminUpdateSettings,
  adminCreateOffer,
  adminUpdateOffer,
  adminDeleteOffer,
  adminStats,
  adminCallers,
  adminCallerHistory,
};
