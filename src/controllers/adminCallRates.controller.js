const {ok, fail} = require('../utils/response');
const callRates = require('../services/callRates.service');

async function listCallRates(req, res) {
  try {
    const rates = await callRates.listCallRates();
    return ok(res, {rates}, 'Call rates fetched');
  } catch (error) {
    console.error('[admin.listCallRates]', error);
    return fail(res, 'Failed to fetch call rates.', 500);
  }
}

async function updateCallRate(req, res) {
  try {
    const rate = await callRates.updateCallRate(
      req.params.level,
      req.body?.coinsPerMinute,
    );
    return ok(res, {rate}, 'Call rate updated');
  } catch (error) {
    console.error('[admin.updateCallRate]', error);
    return fail(res, error.message || 'Failed to update call rate.', error.status || 500);
  }
}

module.exports = {listCallRates, updateCallRate};
