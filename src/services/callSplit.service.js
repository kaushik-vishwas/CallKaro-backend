/**
 * Admin-managed split of call and chat earnings (percent of the receiver's
 * rupee share): receiver / agent / admin. Must total 100.
 *
 * Seeded with 40 / 20 / 40 on first run, then edited from the admin Call Rates
 * tab. Cached in memory so earnings can be calculated synchronously, refreshed
 * after every admin update and periodically (see server.js).
 */
const PlatformSetting = require('../models/PlatformSetting');

const PARTS = ['receiverPercent', 'agentPercent', 'adminPercent'];
const KEYS = {
  receiverPercent: 'callSplitReceiverPercent',
  agentPercent: 'callSplitAgentPercent',
  adminPercent: 'callSplitAdminPercent',
};
const SEED = {receiverPercent: 40, agentPercent: 20, adminPercent: 40};

let cache = null;

/** Synchronous read used by earnings. Returns {receiverPercent, agentPercent, adminPercent}. */
function getCallSplit() {
  return {...SEED, ...(cache || {})};
}

async function seedCallSplit() {
  for (const part of PARTS) {
    const exists = await PlatformSetting.exists({key: KEYS[part]});
    if (!exists) {
      await PlatformSetting.create({key: KEYS[part], value: SEED[part]});
    }
  }
}

async function refreshCallSplit() {
  const docs = await PlatformSetting.find({key: {$in: Object.values(KEYS)}}).lean();
  const next = {};
  for (const part of PARTS) {
    const doc = docs.find(d => d.key === KEYS[part]);
    if (doc && Number.isFinite(doc.value)) next[part] = doc.value;
  }
  cache = Object.keys(next).length === PARTS.length ? next : null;
  return getCallSplit();
}

function parsePercent(label, value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw Object.assign(new Error(`${label} must be between 0 and 100.`), {status: 400});
  }
  return Math.round(num * 100) / 100;
}

async function updateCallSplit(input = {}) {
  const next = {};
  for (const part of PARTS) {
    next[part] = parsePercent(part, input[part]);
  }
  const total = Math.round((next.receiverPercent + next.agentPercent + next.adminPercent) * 100) / 100;
  if (total !== 100) {
    throw Object.assign(
      new Error(`Call split must add up to 100% (currently ${total}%).`),
      {status: 400},
    );
  }
  for (const part of PARTS) {
    await PlatformSetting.findOneAndUpdate(
      {key: KEYS[part]},
      {key: KEYS[part], value: next[part]},
      {upsert: true, new: true, setDefaultsOnInsert: true},
    );
  }
  return refreshCallSplit();
}

/**
 * Agent share as a fraction of the receiver's share, from the admin-set split.
 * Admin screens use this instead of a fixed rate: agentPercent / receiverPercent.
 */
function agentShareRate() {
  const pct = getCallSplit();
  return pct.receiverPercent > 0 ? pct.agentPercent / pct.receiverPercent : 0;
}

module.exports = {
  getCallSplit,
  agentShareRate,
  seedCallSplit,
  refreshCallSplit,
  updateCallSplit,
};
