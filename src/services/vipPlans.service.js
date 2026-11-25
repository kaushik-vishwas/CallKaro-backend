/**
 * Admin-managed VIP subscription plans (weekly / monthly).
 *
 * Plans are cached in memory so existing synchronous readers keep working.
 * The cache loads at startup, refreshes after each admin edit, and refreshes
 * periodically (see server.js) so other instances pick up changes.
 * Config values (VIP_WEEKLY_* / VIP_MONTHLY_*) are only the first-run defaults.
 */
const {config} = require('../config');
const VipPlan = require('../models/VipPlan');

const PLAN_IDS = ['weekly', 'monthly'];

/** Subscriber benefits an admin can switch on/off per plan. */
const BENEFIT_KEYS = [
  'videoDiscount',
  'rechargeBonus',
  'freeChat',
  'crownProfile',
  'prioritySupport',
];

/** Missing flags default to on, so older plan rows keep their benefits. */
function normalizeBenefits(raw) {
  const flags = raw || {};
  return Object.fromEntries(
    BENEFIT_KEYS.map(key => [key, flags[key] === undefined ? true : Boolean(flags[key])]),
  );
}

function fromConfig(id) {
  const p = config.vipPlans?.[id] || {};
  const priceInr = Number(p.priceInr) || 1;
  return normalize({
    id,
    label: p.label || id,
    title: p.title || `${id} VIP`,
    priceInr,
    originalInr: Number(p.originalInr) || priceInr,
    days: Number(p.days) || 1,
    bonusCoins: Number(p.bonusCoins) || 0,
    perDayLabel: p.perDayLabel || '',
    saveBadge: p.saveBadge || null,
    coinDiscountPercent: Number(p.coinDiscountPercent) || 0,
    rechargeBonusPercent: Number(p.rechargeBonusPercent) || 0,
    benefits: normalizeBenefits(p.benefits),
    status: 'active',
  });
}

function normalize(doc) {
  const priceInr = Number(doc.priceInr);
  const days = Number(doc.days);
  return {
    id: doc.id,
    label: doc.label || doc.id,
    title: doc.title,
    priceInr,
    originalInr: Number(doc.originalInr) || priceInr,
    days,
    bonusCoins: Number(doc.bonusCoins) || 0,
    perDayLabel:
      doc.perDayLabel || `₹${Math.round(priceInr / Math.max(1, days))}/day`,
    saveBadge: doc.saveBadge || null,
    coinDiscountPercent: Math.min(90, Math.max(0, Number(doc.coinDiscountPercent) || 0)),
    rechargeBonusPercent: Math.min(50, Math.max(0, Number(doc.rechargeBonusPercent) || 0)),
    benefits: normalizeBenefits(doc.benefits),
    status: doc.status === 'inactive' ? 'inactive' : 'active',
  };
}

let cache = {weekly: fromConfig('weekly'), monthly: fromConfig('monthly')};

/** Synchronous lookup used by billing/activation. Null if unknown id. */
function getVipPlan(planId) {
  return cache[planId] ? {...cache[planId]} : null;
}

/** All plans keyed by id (admin view, includes inactive). */
function getVipPlanCache() {
  return {weekly: {...cache.weekly}, monthly: {...cache.monthly}};
}

async function seedVipPlans() {
  for (const id of PLAN_IDS) {
    const existing = await VipPlan.findOne({id}).lean();
    if (!existing) {
      await VipPlan.create(fromConfig(id));
      continue;
    }
    // One-time move to the 2-tier subscription model (₹499 / ₹899 with coin
    // discounts). Rows saved before coinDiscountPercent existed get the new
    // defaults. Later admin edits are never overwritten.
    if (existing.coinDiscountPercent === undefined) {
      const defaults = fromConfig(id);
      await VipPlan.updateOne(
        {id},
        {
          $set: {
            priceInr: defaults.priceInr,
            originalInr: defaults.originalInr,
            coinDiscountPercent: defaults.coinDiscountPercent,
            // Old per-day text and "SAVE 30%" badge belong to the previous prices.
            perDayLabel: '',
            saveBadge: null,
          },
        },
      );
    }
    // Recharge bonus was added after the plans were first migrated.
    // Benefit checkboxes were added after the plans were first migrated.
    if (existing.benefits === undefined) {
      await VipPlan.updateOne(
        {id},
        {$set: {benefits: normalizeBenefits(null)}},
      );
    }
    if (existing.rechargeBonusPercent === undefined) {
      await VipPlan.updateOne(
        {id},
        {$set: {rechargeBonusPercent: fromConfig(id).rechargeBonusPercent}},
      );
    }
  }
}

async function refreshVipPlans() {
  const docs = await VipPlan.find({id: {$in: PLAN_IDS}}).lean();
  const next = {...cache};
  for (const doc of docs) {
    next[doc.id] = normalize(doc);
  }
  cache = next;
  return getVipPlanCache();
}

function discountPercent(plan) {
  return plan.originalInr > plan.priceInr
    ? Math.round(((plan.originalInr - plan.priceInr) / plan.originalInr) * 100)
    : 0;
}

/** Coin-rate reduction (%) while this plan is active. 0 if unknown plan. */
function getVipCoinDiscountPercent(planId) {
  // Unchecked "video discount" benefit means no coin discount on this plan.
  if (!cache[planId]?.benefits?.videoDiscount) return 0;
  return cache[planId]?.coinDiscountPercent || 0;
}

/** Whether a plan grants a benefit (checkbox in the admin Subscriptions tab). */
function hasVipBenefit(planId, key) {
  return Boolean(cache[planId]?.benefits?.[key]);
}

/** Discounted per-minute coin rate for a VIP caller on `planId`. */
function applyVipCoinDiscount(baseRate, planId) {
  const pct = getVipCoinDiscountPercent(planId);
  return Math.max(1, Math.round(Number(baseRate) * (1 - pct / 100)));
}

/** Shape the caller app renders. */
function toCallerPlan(plan) {
  return {
    id: plan.id,
    label: plan.label,
    title: plan.title,
    priceInr: plan.priceInr,
    originalInr: plan.originalInr,
    days: plan.days,
    bonusCoins: plan.bonusCoins,
    perDayLabel: plan.perDayLabel,
    saveBadge: plan.saveBadge,
    discountPercent: discountPercent(plan),
    coinDiscountPercent: plan.coinDiscountPercent,
    rechargeBonusPercent: plan.rechargeBonusPercent,
    benefits: plan.benefits,
  };
}

/** Recharge bonus (% of recharged coins) for a plan. 0 if unknown plan. */
function getVipRechargeBonusPercent(planId) {
  if (!cache[planId]?.benefits?.rechargeBonus) return 0;
  return cache[planId]?.rechargeBonusPercent || 0;
}

/** Active plans for the caller app, weekly first. */
function listActiveVipPlansForCaller() {
  return PLAN_IDS.map(id => cache[id])
    .filter(plan => plan && plan.status === 'active')
    .map(toCallerPlan);
}

function fail(message) {
  return Object.assign(new Error(message), {status: 400});
}

function requireInt(value, label, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw fail(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return num;
}

function optionalText(value, label, max) {
  const text = String(value ?? '').trim();
  if (text.length > max) throw fail(`${label} must be ${max} characters or fewer.`);
  return text;
}

async function updateVipPlan(planId, body = {}) {
  const current = cache[planId];
  if (!current) {
    throw Object.assign(new Error('VIP plan not found.'), {status: 404});
  }

  const title = optionalText(body.title ?? current.title, 'Title', 60);
  if (!title) throw fail('Title is required.');
  const priceInr = requireInt(body.priceInr ?? current.priceInr, 'Price', 1, 100000);
  // If the price moves above the struck-through original, lift the original too.
  const originalInr = requireInt(
    body.originalInr ?? Math.max(current.originalInr, priceInr),
    'Original price',
    priceInr,
    100000,
  );
  const coinDiscountPercent = requireInt(
    body.coinDiscountPercent ?? current.coinDiscountPercent,
    'Coin rate reduction',
    0,
    90,
  );
  const rechargeBonusPercent = requireInt(
    body.rechargeBonusPercent ?? current.rechargeBonusPercent,
    'Recharge bonus',
    0,
    50,
  );
  const benefits = normalizeBenefits({...current.benefits, ...(body.benefits || {})});
  const days = requireInt(body.days ?? current.days, 'Duration (days)', 1, 365);
  const bonusCoins = requireInt(
    body.bonusCoins ?? current.bonusCoins,
    'Bonus coins',
    0,
    1000000,
  );
  const perDayLabel = optionalText(body.perDayLabel ?? current.perDayLabel, 'Per-day label', 60);
  const saveBadge = optionalText(body.saveBadge ?? current.saveBadge ?? '', 'Save badge', 30);
  const status = (body.status ?? current.status) === 'inactive' ? 'inactive' : 'active';

  await VipPlan.findOneAndUpdate(
    {id: planId},
    {
      id: planId,
      label: current.label,
      title,
      priceInr,
      originalInr,
      days,
      bonusCoins,
      perDayLabel,
      saveBadge: saveBadge || null,
      coinDiscountPercent,
      rechargeBonusPercent,
      benefits,
      status,
    },
    {upsert: true, new: true, setDefaultsOnInsert: true},
  );
  await refreshVipPlans();
  return cache[planId] ? {...cache[planId]} : null;
}

module.exports = {
  PLAN_IDS,
  getVipPlan,
  getVipPlanCache,
  seedVipPlans,
  refreshVipPlans,
  listActiveVipPlansForCaller,
  discountPercent,
  getVipCoinDiscountPercent,
  getVipRechargeBonusPercent,
  hasVipBenefit,
  BENEFIT_KEYS,
  applyVipCoinDiscount,
  updateVipPlan,
};
