/**
 * Admin-managed coin ↔ rupee value ("coins per ₹1").
 *
 * The first value is seeded from the existing config (COINS_PER_100_INR / 100),
 * so nothing changes until an admin edits it on the Call Rates tab. After that
 * the database value wins. It is cached in memory so conversions stay
 * synchronous, refreshed after every admin update, and refreshed periodically
 * (see server.js) so other instances pick up changes.
 */
const {config} = require('../config');
const PlatformSetting = require('../models/PlatformSetting');

const KEY = 'coinsPerRupee';
const MAX_COINS_PER_RUPEE = 100000;

/** Value used only until the database has one (the seed). */
function seedCoinsPerRupee() {
  const per100 = Number(config.coinsPer100Inr);
  return per100 > 0 ? per100 / 100 : 25;
}

let cache = null;

/** Synchronous read used by earnings and wallet conversions. */
function getCoinsPerRupee() {
  return cache ?? seedCoinsPerRupee();
}

/** Creates the setting with the seed value if it does not exist yet. */
async function seedCoinValue() {
  const exists = await PlatformSetting.exists({key: KEY});
  if (!exists) {
    await PlatformSetting.create({key: KEY, value: seedCoinsPerRupee()});
  }
}

async function refreshCoinValue() {
  const doc = await PlatformSetting.findOne({key: KEY}).lean();
  if (doc && doc.value > 0) cache = doc.value;
  return getCoinsPerRupee();
}

function parseCoinsPerRupee(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_COINS_PER_RUPEE) {
    throw Object.assign(
      new Error(`Coins per ₹1 must be a number greater than 0 and up to ${MAX_COINS_PER_RUPEE}.`),
      {status: 400},
    );
  }
  return Math.round(num * 10000) / 10000;
}

async function updateCoinValue(value) {
  const coinsPerRupee = parseCoinsPerRupee(value);
  await PlatformSetting.findOneAndUpdate(
    {key: KEY},
    {key: KEY, value: coinsPerRupee},
    {upsert: true, new: true, setDefaultsOnInsert: true},
  );
  await refreshCoinValue();
  return getCoinsPerRupee();
}

/** Coins → rupees, rounded to paise. */
function coinsToInr(coins) {
  const value = (Number(coins) || 0) / getCoinsPerRupee();
  return Math.round(value * 100) / 100;
}

/** Rupees → whole coins. */
function inrToCoins(amountInr) {
  return Math.round((Number(amountInr) || 0) * getCoinsPerRupee());
}

module.exports = {
  getCoinsPerRupee,
  seedCoinValue,
  refreshCoinValue,
  updateCoinValue,
  coinsToInr,
  inrToCoins,
};
