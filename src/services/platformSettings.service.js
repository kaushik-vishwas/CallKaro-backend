/**
 * Admin-managed money and platform settings (Money & Settings tab).
 *
 * Numbers and text are stored one document per key in PlatformSetting and
 * cached in memory so the app code can read them synchronously. Seed values
 * are used only the first time a key is created; after that the admin value wins.
 */
const PlatformSetting = require('../models/PlatformSetting');

const NUMBER_SETTINGS = {
  welcomeFreeMinutes: {seed: 5, min: 0, max: 1000, integer: true},
  withdrawFeeRate: {seed: 0.03, min: 0, max: 1, integer: false},
  withdrawMinBalanceInr: {seed: 1000, min: 0, max: 10000000, integer: true},
  withdrawMinAmountInr: {seed: 100, min: 1, max: 10000000, integer: true},
  coinsPerChatMessage: {seed: 10, min: 0, max: 100000, integer: true},
  milestone30Coins: {seed: 50, min: 0, max: 1000000, integer: true},
  milestone60Coins: {seed: 100, min: 0, max: 1000000, integer: true},
  milestone120Coins: {seed: 150, min: 0, max: 1000000, integer: true},
  // Receiver withdrawal rules (managed on the Withdrawal Rules tab).
  withdrawSystemEnabled: {seed: 1, min: 0, max: 1, integer: true},
  withdrawEligibilityCoins: {seed: 100000, min: 1, max: 1000000000, integer: true},
  withdrawImmediatePct: {seed: 80, min: 0, max: 100, integer: true},
  withdrawLockedPct: {seed: 20, min: 0, max: 100, integer: true},
  withdrawLockHours: {seed: 24, min: 0, max: 8760, integer: true},
};

const TEXT_SETTINGS = {
  supportEmail: {seed: 'support@callkaro.com'},
  supportPhone: {seed: '+91 1800 000 2244'},
  supportHours: {seed: 'Mon–Sat, 9:00 AM – 7:00 PM IST'},
};

const storeKey = key => `platform:${key}`;
const cache = {};

function numberOf(key) {
  const v = cache[key];
  return typeof v === 'number' ? v : NUMBER_SETTINGS[key].seed;
}

function textOf(key) {
  const v = cache[key];
  return typeof v === 'string' ? v : TEXT_SETTINGS[key].seed;
}

/** Synchronous reads for the rest of the backend. */
function getPlatformNumber(key) {
  return numberOf(key);
}
function getPlatformText(key) {
  return textOf(key);
}

async function seedPlatformSettings() {
  for (const [key, def] of Object.entries(NUMBER_SETTINGS)) {
    const exists = await PlatformSetting.exists({key: storeKey(key)});
    if (!exists) {
      await PlatformSetting.create({key: storeKey(key), value: def.seed});
    }
  }
  for (const [key, def] of Object.entries(TEXT_SETTINGS)) {
    const exists = await PlatformSetting.exists({key: storeKey(key)});
    if (!exists) {
      await PlatformSetting.create({key: storeKey(key), text: def.seed});
    }
  }
}

async function refreshPlatformSettings() {
  const docs = await PlatformSetting.find({
    key: {$in: [...Object.keys(NUMBER_SETTINGS), ...Object.keys(TEXT_SETTINGS)].map(storeKey)},
  }).lean();
  for (const doc of docs) {
    const key = String(doc.key).replace(/^platform:/, '');
    if (NUMBER_SETTINGS[key] && typeof doc.value === 'number') cache[key] = doc.value;
    if (TEXT_SETTINGS[key] && typeof doc.text === 'string') cache[key] = doc.text;
  }
  return getAllPlatformSettings();
}

function getAllPlatformSettings() {
  const out = {};
  for (const key of Object.keys(NUMBER_SETTINGS)) out[key] = numberOf(key);
  for (const key of Object.keys(TEXT_SETTINGS)) out[key] = textOf(key);
  return out;
}

function parseNumber(key, value) {
  const def = NUMBER_SETTINGS[key];
  const num = Number(value);
  if (!Number.isFinite(num) || num < def.min || num > def.max) {
    throw Object.assign(
      new Error(`${key} must be a number between ${def.min} and ${def.max}.`),
      {status: 400},
    );
  }
  if (def.integer && !Number.isInteger(num)) {
    throw Object.assign(new Error(`${key} must be a whole number.`), {status: 400});
  }
  return def.integer ? num : Math.round(num * 10000) / 10000;
}

function parseText(key, value) {
  const text = String(value ?? '').trim();
  if (!text) {
    throw Object.assign(new Error(`${key} cannot be empty.`), {status: 400});
  }
  return text.slice(0, 200);
}

/** Saves any subset of the settings. Unknown keys are rejected. */
async function updatePlatformSettings(input = {}) {
  const next = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (NUMBER_SETTINGS[key]) next[key] = parseNumber(key, value);
    else if (TEXT_SETTINGS[key]) next[key] = parseText(key, value);
    else throw Object.assign(new Error(`Unknown setting: ${key}`), {status: 400});
  }
  for (const [key, value] of Object.entries(next)) {
    const update = NUMBER_SETTINGS[key] ? {value} : {text: value};
    await PlatformSetting.findOneAndUpdate(
      {key: storeKey(key)},
      {key: storeKey(key), ...update},
      {upsert: true, new: true, setDefaultsOnInsert: true},
    );
  }
  return refreshPlatformSettings();
}

module.exports = {
  getPlatformNumber,
  getPlatformText,
  getAllPlatformSettings,
  seedPlatformSettings,
  refreshPlatformSettings,
  updatePlatformSettings,
};
