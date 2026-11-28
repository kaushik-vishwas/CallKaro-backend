const {ok, fail} = require('../utils/response');
const platformSettings = require('../services/platformSettings.service');
const coinValue = require('../services/coinValue.service');
const callSplit = require('../services/callSplit.service');

/** Everything on the Money & Settings tab, in one response. */
async function getMoneySettings(req, res) {
  try {
    return ok(
      res,
      {
        settings: platformSettings.getAllPlatformSettings(),
        coinsPerRupee: coinValue.getCoinsPerRupee(),
        callSplit: callSplit.getCallSplit(),
      },
      'Settings fetched',
    );
  } catch (error) {
    console.error('[admin.getMoneySettings]', error);
    return fail(res, 'Failed to fetch settings.', 500);
  }
}

/** Saves any of the platform settings (numbers and text). */
async function updateMoneySettings(req, res) {
  try {
    const settings = await platformSettings.updatePlatformSettings(req.body || {});
    return ok(res, {settings}, 'Settings updated');
  } catch (error) {
    console.error('[admin.updateMoneySettings]', error);
    return fail(res, error.message || 'Failed to update settings.', error.status || 500);
  }
}

/** Help & Support: the contact details shown to users, saved as platform settings. */
async function getHelpSupport(req, res) {
  try {
    const s = platformSettings.getAllPlatformSettings();
    return ok(res, {help: {email: s.supportEmail, phone: s.supportPhone, hours: s.supportHours}}, 'Help support fetched');
  } catch (error) {
    console.error('[admin.getHelpSupport]', error);
    return fail(res, 'Failed to fetch help info.', 500);
  }
}

async function updateHelpSupport(req, res) {
  try {
    const body = req.body || {};
    await platformSettings.updatePlatformSettings({
      supportEmail: body.email,
      supportPhone: body.phone,
      supportHours: body.hours,
    });
    const s = platformSettings.getAllPlatformSettings();
    return ok(res, {help: {email: s.supportEmail, phone: s.supportPhone, hours: s.supportHours}}, 'Help support updated');
  } catch (error) {
    console.error('[admin.updateHelpSupport]', error);
    return fail(res, error.message || 'Failed to update help info.', error.status || 500);
  }
}

module.exports = {getMoneySettings, updateMoneySettings, getHelpSupport, updateHelpSupport};
