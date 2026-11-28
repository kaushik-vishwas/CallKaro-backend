const {ok, fail} = require('../utils/response');
const callRates = require('../services/callRates.service');
const coinValue = require('../services/coinValue.service');
const callSplit = require('../services/callSplit.service');

async function listCallRates(req, res) {
  try {
    const rates = await callRates.listCallRates();
    return ok(
      res,
      {
        rates,
        coinsPerRupee: coinValue.getCoinsPerRupee(),
        callSplit: callSplit.getCallSplit(),
      },
      'Call rates fetched',
    );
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

async function updateCoinValue(req, res) {
  try {
    const coinsPerRupee = await coinValue.updateCoinValue(req.body?.coinsPerRupee);
    return ok(res, {coinsPerRupee}, 'Coin value updated');
  } catch (error) {
    console.error('[admin.updateCoinValue]', error);
    return fail(res, error.message || 'Failed to update coin value.', error.status || 500);
  }
}

async function updateCallSplit(req, res) {
  try {
    const split = await callSplit.updateCallSplit(req.body || {});
    return ok(res, {callSplit: split}, 'Call split updated');
  } catch (error) {
    console.error('[admin.updateCallSplit]', error);
    return fail(res, error.message || 'Failed to update call split.', error.status || 500);
  }
}

module.exports = {listCallRates, updateCallRate, updateCoinValue, updateCallSplit};
