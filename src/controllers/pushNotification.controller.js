const {ok, fail} = require('../utils/response');
const service = require('../services/pushNotification.service');

function errorStatus(error) {
  return error?.status || error?.statusCode || 500;
}

// ---------------------------------------------------------------------------
// Caller
// ---------------------------------------------------------------------------

async function registerDevice(req, res) {
  try {
    const data = await service.registerDevice(req.auth.userId, req.body || {});
    return ok(res, data, 'Device registered', 201);
  } catch (error) {
    console.error('[caller.pushDevice.register]', error);
    return fail(res, error.message || 'Failed to register device.', errorStatus(error));
  }
}

async function unregisterDevice(req, res) {
  try {
    const data = await service.unregisterDevice(req.auth.userId, req.body?.token);
    return ok(res, data, 'Device removed');
  } catch (error) {
    console.error('[caller.pushDevice.unregister]', error);
    return fail(res, error.message || 'Failed to remove device.', errorStatus(error));
  }
}

async function getPreference(req, res) {
  try {
    const data = await service.getCallerPreference(req.auth.userId);
    return ok(res, data, 'Preference fetched');
  } catch (error) {
    console.error('[caller.pushPreference.get]', error);
    return fail(res, 'Failed to load preference.', 500);
  }
}

async function setPreference(req, res) {
  try {
    const data = await service.setCallerPreference(req.auth.userId, req.body?.enabled);
    return ok(res, data, 'Preference saved');
  } catch (error) {
    console.error('[caller.pushPreference.set]', error);
    return fail(res, error.message || 'Failed to save preference.', errorStatus(error));
  }
}

async function recordClick(req, res) {
  try {
    const data = await service.recordClick(req.auth.userId, req.params.deliveryId);
    return ok(res, data, 'Click recorded');
  } catch (error) {
    console.error('[caller.pushClick]', error);
    return fail(res, error.message || 'Failed to record click.', errorStatus(error));
  }
}

async function receiverCard(req, res) {
  try {
    const {getDiscoverReceiverCard} = require('../services/caller.service');
    const receiver = await getDiscoverReceiverCard(req.auth.userId, String(req.params.receiverId || ''));
    if (!receiver) return fail(res, 'This profile is not available right now.', 404);
    return ok(res, {receiver}, 'Profile fetched');
  } catch (error) {
    console.error('[caller.receiverCard]', error);
    return fail(res, 'Failed to load profile.', 500);
  }
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

async function adminGetSettings(req, res) {
  try {
    const settings = service.toSettingsView(await service.getSettings());
    return ok(res, {settings}, 'Push settings fetched');
  } catch (error) {
    console.error('[admin.push.settings.get]', error);
    return fail(res, 'Failed to load push settings.', 500);
  }
}

async function adminUpdateSettings(req, res) {
  try {
    const settings = await service.updateSettings(req.body || {});
    return ok(res, {settings}, 'Push settings saved');
  } catch (error) {
    console.error('[admin.push.settings.update]', error);
    return fail(res, error.message || 'Failed to save push settings.', errorStatus(error));
  }
}

async function adminReport(req, res) {
  try {
    const report = await service.getReport(req.query || {});
    return ok(res, {report}, 'Push report fetched');
  } catch (error) {
    console.error('[admin.push.report]', error);
    return fail(res, 'Failed to load push report.', 500);
  }
}

async function adminDeliveries(req, res) {
  try {
    const data = await service.listDeliveries(req.query || {});
    return ok(res, data, 'Deliveries fetched');
  } catch (error) {
    console.error('[admin.push.deliveries]', error);
    return fail(res, 'Failed to load deliveries.', 500);
  }
}

// ---------------------------------------------------------------------------
// Receiver devices
// ---------------------------------------------------------------------------

async function registerReceiverDevice(req, res) {
  try {
    const data = await service.registerReceiverDevice(req.auth.receiverId, req.body || {});
    return ok(res, data, 'Device registered', 201);
  } catch (error) {
    console.error('[receiver.pushDevice.register]', error);
    return fail(res, error.message || 'Failed to register device.', errorStatus(error));
  }
}

async function unregisterReceiverDevice(req, res) {
  try {
    const data = await service.unregisterReceiverDevice(req.auth.receiverId, (req.body || {}).token);
    return ok(res, data, 'Device unregistered');
  } catch (error) {
    console.error('[receiver.pushDevice.unregister]', error);
    return fail(res, error.message || 'Failed to unregister device.', errorStatus(error));
  }
}

module.exports = {
  registerReceiverDevice,
  unregisterReceiverDevice,

  registerDevice,
  unregisterDevice,
  getPreference,
  setPreference,
  recordClick,
  receiverCard,
  adminGetSettings,
  adminUpdateSettings,
  adminReport,
  adminDeliveries,
};
