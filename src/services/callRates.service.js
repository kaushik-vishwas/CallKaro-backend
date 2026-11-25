/**
 * Admin-managed per-minute call rates by receiver category (level 1–3).
 *
 * Rates are cached in memory so the call billing code can read them
 * synchronously. The cache is loaded at startup, refreshed after every admin
 * update, and refreshed periodically (see server.js) so other instances pick
 * up changes too. A change applies to calls started after it is saved.
 */
const {config} = require('../config');
const CallRate = require('../models/CallRate');
const {applyVipCoinDiscount} = require('./vipPlans.service');

const LEVELS = [1, 2, 3];
const LABELS = {1: 'Level 1', 2: 'Level 2', 3: 'Level 3'};

function defaultRate(level) {
  const rates = config.receiverCoinRatesByLevel || {};
  return Math.max(1, Number(rates[level]) || 1600);
}

// Fallback values until the cache is loaded from the database.
let cache = {1: defaultRate(1), 2: defaultRate(2), 3: defaultRate(3)};

/** Synchronous read used by call billing. Returns {1: n, 2: n, 3: n}. */
function getCallRatesByLevel() {
  return {...cache};
}

/** Creates any missing level with the configured default. Existing edits are kept. */
async function seedCallRates() {
  for (const level of LEVELS) {
    const exists = await CallRate.exists({level});
    if (!exists) {
      await CallRate.create({level, coinsPerMinute: defaultRate(level)});
    }
  }
}

async function refreshCallRates() {
  const docs = await CallRate.find({level: {$in: LEVELS}}).lean();
  const next = {...cache};
  for (const doc of docs) {
    if (doc.coinsPerMinute > 0) next[doc.level] = doc.coinsPerMinute;
  }
  cache = next;
  return getCallRatesByLevel();
}

function toItem(level, coinsPerMinute) {
  return {
    level,
    label: LABELS[level],
    coinsPerMinute,
    // Same split the billing code uses: receiver earns half the charge.
    receiverSharePerMinute: Math.max(1, Math.round(coinsPerMinute / 2)),
    // VIP caller rate per subscription plan (reduction set on the Subscriptions tab).
    vipCoinsPerMinute: {
      weekly: applyVipCoinDiscount(coinsPerMinute, 'weekly'),
      monthly: applyVipCoinDiscount(coinsPerMinute, 'monthly'),
    },
  };
}

async function listCallRates() {
  await refreshCallRates();
  return LEVELS.map(level => toItem(level, cache[level]));
}

function parseRate(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 100000) {
    throw Object.assign(
      new Error('Coins per minute must be a whole number between 1 and 100000.'),
      {status: 400},
    );
  }
  return num;
}

async function updateCallRate(level, coinsPerMinute) {
  const lvl = Number(level);
  if (!LEVELS.includes(lvl)) {
    throw Object.assign(new Error('Category must be Level 1, 2 or 3.'), {status: 400});
  }
  const rate = parseRate(coinsPerMinute);
  await CallRate.findOneAndUpdate(
    {level: lvl},
    {level: lvl, coinsPerMinute: rate},
    {upsert: true, new: true, setDefaultsOnInsert: true},
  );
  await refreshCallRates();
  return toItem(lvl, cache[lvl]);
}

module.exports = {
  LEVELS,
  getCallRatesByLevel,
  seedCallRates,
  refreshCallRates,
  listCallRates,
  updateCallRate,
};
