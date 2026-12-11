const crypto = require('crypto');
const Gift = require('../models/Gift');
const GiftSettings = require('../models/GiftSettings');
const GiftTransaction = require('../models/GiftTransaction');
const Caller = require('../models/Caller');
const Agent = require('../models/Agent');
const Receiver = require('../models/Receiver');
const PlatformStats = require('../models/PlatformStats');
const EarningLedger = require('../models/EarningLedger');
const storageService = require('./storage.service');
const {GIFT_CATEGORIES} = require('../models/Gift');
const {coinsToInr} = require('./earnings.service');

const MAX_QUANTITY = 99;
const GIFT_MEDIA_FOLDER = 'gifts';

/** Starter catalog. Prices are placeholders; edit them in the admin panel. */
const DEFAULT_GIFTS = [
  {id: 'rose', name: 'Rose', emoji: '🌹', image: 'rose.svg', category: 'Basic', coins: 100},
  {id: 'love-gift-box', name: 'Love Gift Box', emoji: '🎁', image: 'love-gift-box.svg', category: 'Basic', coins: 300},
  {id: 'celebration-glasses', name: 'Celebration Glasses', emoji: '🥂', image: 'celebration-glasses.svg', category: 'Basic', coins: 500},
  {id: 'love-heart', name: 'Love Heart', emoji: '❤️', image: 'love-heart.svg', category: 'Romantic', coins: 200},
  {id: 'teddy-bear', name: 'Teddy Bear', emoji: '🧸', image: 'teddy-bear.svg', category: 'Romantic', coins: 400},
  {id: 'gold-necklace', name: 'Gold Necklace', emoji: '📿', image: 'gold-necklace.svg', category: 'Premium', coins: 1000},
  {id: 'diamond-star', name: 'Diamond Star', emoji: '⭐', image: 'diamond-star.svg', category: 'Premium', coins: 1500},
  {id: 'royal-crown', name: 'Royal Crown', emoji: '👑', image: 'royal-crown.svg', category: 'Luxury', coins: 3000},
  {id: 'diamond-ring', name: 'Diamond Ring', emoji: '💍', image: 'diamond-ring.svg', category: 'Luxury', coins: 5000},
  {id: 'luxury-car', name: 'Luxury Car', emoji: '🚗', image: 'luxury-car.svg', category: 'Luxury', coins: 10000},
];

const DEFAULT_IMAGE_BY_ID = Object.fromEntries(
  DEFAULT_GIFTS.map(gift => [gift.id, gift.image]),
);

/**
 * Absolute URL of the bundled default artwork. Uses PUBLIC_BASE_URL so the apps
 * can load it; without it the path is relative (fine for same-origin admin use).
 */
function defaultImageUrl(giftId) {
  const file = DEFAULT_IMAGE_BY_ID[giftId];
  if (!file) return null;
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return `${base}/assets/gifts/${file}`;
}

function httpError(message, status) {
  return Object.assign(new Error(message), {statusCode: status, status});
}

function randomId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

/** Mongo filter value for a field that may be missing on legacy docs. */
function exactMatch(value) {
  return value === undefined || value === null ? {$exists: false} : value;
}

// ---------------------------------------------------------------------------
// Settings & split
// ---------------------------------------------------------------------------

async function getSettings() {
  const doc = await GiftSettings.findOneAndUpdate(
    {id: 'global'},
    {$setOnInsert: {id: 'global'}},
    {upsert: true, new: true, setDefaultsOnInsert: true},
  ).lean();
  return {
    adminPercent: doc.adminPercent,
    receiverPercent: doc.receiverPercent,
    agentPercent: doc.agentPercent,
  };
}

function validatePercents({adminPercent, receiverPercent, agentPercent}) {
  const parts = {adminPercent, receiverPercent, agentPercent};
  for (const [key, value] of Object.entries(parts)) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw httpError(`${key} must be between 0 and 100.`, 400);
    }
    parts[key] = Math.round(num * 100) / 100;
  }
  const total =
    Math.round(
      (parts.adminPercent + parts.receiverPercent + parts.agentPercent) * 100,
    ) / 100;
  if (total !== 100) {
    throw httpError(`Gift split must add up to 100% (currently ${total}%).`, 400);
  }
  return parts;
}

function pickPercents(body) {
  const out = {};
  for (const key of ['adminPercent', 'receiverPercent', 'agentPercent']) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

async function updateSettings(body = {}) {
  const current = await getSettings();
  const next = validatePercents({...current, ...pickPercents(body)});
  await GiftSettings.updateOne({id: 'global'}, {$set: next}, {upsert: true});
  return next;
}

/**
 * Split a coin total across admin / receiver / agent.
 * Receiver and agent shares are floored; admin takes the remainder so the
 * three always sum to the total. With no agent, the agent share goes to admin.
 */
function splitGiftCoins(totalCoins, percents, hasAgent) {
  const total = Math.max(0, Math.floor(Number(totalCoins) || 0));
  const receiverCoins = Math.floor((total * percents.receiverPercent) / 100);
  const agentCoins = hasAgent
    ? Math.floor((total * percents.agentPercent) / 100)
    : 0;
  const adminCoins = total - receiverCoins - agentCoins;
  return {totalCoins: total, receiverCoins, agentCoins, adminCoins};
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

async function seedDefaultGifts() {
  const count = await Gift.estimatedDocumentCount();
  if (count > 0) return 0;
  await Gift.insertMany(
    DEFAULT_GIFTS.map((gift, index) => ({
      ...gift,
      mediaType: '',
      mediaKey: '',
      status: 'active',
      sortOrder: index,
    })),
  );
  return DEFAULT_GIFTS.length;
}

/** Uploaded image if the admin set one, otherwise the bundled default artwork. */
async function resolveMediaUrl(gift) {
  if (gift.mediaKey) {
    try {
      return await storageService.toAccessUrl(gift.mediaKey);
    } catch (_err) {
      // fall through to the default artwork
    }
  }
  return defaultImageUrl(gift.id);
}

async function toPublicGift(gift) {
  const uploaded = Boolean(gift.mediaKey);
  return {
    id: gift.id,
    name: gift.name,
    emoji: gift.emoji,
    category: gift.category,
    coins: gift.coins,
    mediaUrl: await resolveMediaUrl(gift),
    mediaType: uploaded ? gift.mediaType || 'image' : 'image',
    hasCustomImage: uploaded,
  };
}

/** Active catalog for callers. */
async function listActiveGifts() {
  const gifts = await Gift.find({status: 'active'})
    .sort({sortOrder: 1, coins: 1})
    .lean();
  return Promise.all(gifts.map(toPublicGift));
}

async function findActiveGift(giftId) {
  const id = String(giftId || '').trim();
  if (!id) return null;
  return Gift.findOne({id, status: 'active'}).lean();
}

function normalizeQuantity(value) {
  const qty =
    value === undefined || value === null || value === '' ? 1 : Number(value);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QUANTITY) {
    throw httpError(
      `Quantity must be a whole number from 1 to ${MAX_QUANTITY}.`,
      400,
    );
  }
  return qty;
}

async function listAllGifts() {
  const gifts = await Gift.find().sort({sortOrder: 1, coins: 1}).lean();
  return Promise.all(
    gifts.map(async gift => ({
      ...(await toPublicGift(gift)),
      status: gift.status,
      sortOrder: gift.sortOrder,
      createdAt: gift.createdAt,
      updatedAt: gift.updatedAt,
    })),
  );
}

function sanitizeGiftInput(body = {}, {partial = false} = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) throw httpError('Gift name is required.', 400);
    out.name = name.slice(0, 60);
  }
  if (!partial || body.emoji !== undefined) {
    out.emoji = String(body.emoji || '🎁').trim().slice(0, 8) || '🎁';
  }
  if (!partial || body.category !== undefined) {
    const category = String(body.category || '').trim();
    if (!GIFT_CATEGORIES.includes(category)) {
      throw httpError(
        `Category must be one of: ${GIFT_CATEGORIES.join(', ')}.`,
        400,
      );
    }
    out.category = category;
  }
  if (!partial || body.coins !== undefined) {
    const coins = Number(body.coins);
    if (!Number.isInteger(coins) || coins < 1) {
      throw httpError(
        'Price must be a whole number of coins, greater than 0.',
        400,
      );
    }
    out.coins = coins;
  }
  if (body.status !== undefined) {
    out.status = body.status === 'inactive' ? 'inactive' : 'active';
  }
  if (body.sortOrder !== undefined) {
    out.sortOrder = Number(body.sortOrder) || 0;
  }
  return out;
}

async function createGift(body = {}) {
  const fields = sanitizeGiftInput(body);
  const gift = await Gift.create({
    id: `gift-${crypto.randomUUID().slice(0, 8)}`,
    mediaKey: '',
    mediaType: '',
    status: 'active',
    ...fields,
  });
  return toPublicGift(gift.toObject());
}

async function updateGift(id, body = {}) {
  const gift = await Gift.findOne({id});
  if (!gift) return null;
  Object.assign(gift, sanitizeGiftInput(body, {partial: true}));
  await gift.save();
  return toPublicGift(gift.toObject());
}

/** Deletes only gifts that were never sent; otherwise the admin should deactivate. */
async function deleteGift(id) {
  const used = await GiftTransaction.exists({giftId: id});
  if (used) {
    throw httpError(
      'This gift has been sent before. Deactivate it instead of deleting.',
      409,
    );
  }
  const result = await Gift.deleteOne({id});
  return result.deletedCount > 0;
}

async function attachGiftMedia(id, {buffer, originalName, mimeType}) {
  const gift = await Gift.findOne({id});
  if (!gift) return null;
  const uploaded = await storageService.uploadFile({
    buffer,
    originalName,
    mimeType,
    folder: GIFT_MEDIA_FOLDER,
  });
  gift.mediaKey = uploaded.key;
  gift.mediaType =
    mimeType.startsWith('image/') && mimeType !== 'image/gif'
      ? 'image'
      : 'animation';
  await gift.save();
  return toPublicGift(gift.toObject());
}

// ---------------------------------------------------------------------------
// Money movement
// ---------------------------------------------------------------------------

/**
 * Deduct coins from the caller: reward coins first, then wallet.
 * Compare-and-set on the observed balances, so two concurrent sends
 * cannot both spend the same coins.
 */
async function debitCaller(callerId, cost) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const caller = await Caller.findOne({id: callerId})
      .select('coins rewardCoins promoCoins')
      .lean();
    if (!caller) throw httpError('Caller not found.', 404);

    const promo = Math.max(0, Number(caller.promoCoins) || 0);
    const reward = Math.max(0, Number(caller.rewardCoins) || 0);
    const wallet = Math.max(0, Number(caller.coins) || 0);
    if (promo + reward + wallet < cost) {
      throw httpError('Not enough coins to send this gift.', 402);
    }

    // Order: promo coins, then daily reward coins, then purchased wallet coins.
    const fromPromo = Math.min(promo, cost);
    const fromReward = Math.min(reward, cost - fromPromo);
    const fromWallet = cost - fromPromo - fromReward;
    const result = await Caller.updateOne(
      {
        id: callerId,
        promoCoins: exactMatch(caller.promoCoins),
        rewardCoins: exactMatch(caller.rewardCoins),
        coins: exactMatch(caller.coins),
      },
      {
        $set: {
          promoCoins: promo - fromPromo,
          rewardCoins: reward - fromReward,
          coins: wallet - fromWallet,
        },
      },
    );
    if (result.modifiedCount === 1) {
      return {fromPromo, fromReward, fromWallet};
    }
  }
  throw httpError('Could not process the payment. Please try again.', 409);
}

async function refundCaller(callerId, {fromPromo = 0, fromReward = 0, fromWallet = 0}) {
  await Caller.updateOne(
    {id: callerId},
    {$inc: {promoCoins: fromPromo, rewardCoins: fromReward, coins: fromWallet}},
  );
}

/**
 * Post the three shares of a gift transaction to earnings and store the
 * INR equivalents on the transaction.
 *  - Receiver: wallet + lifetime earnings, plus an earnings ledger row.
 *  - Agent: agent earnings.
 *  - Admin: platform stats.
 */
async function creditShares(transaction, agentId) {
  const receiverInr = coinsToInr(transaction.receiverCoins);
  const agentInr = agentId ? coinsToInr(transaction.agentCoins) : 0;
  const adminInr =
    Math.round(
      (coinsToInr(transaction.totalCoins) - receiverInr - agentInr) * 100,
    ) / 100;

  if (receiverInr > 0) {
    await Receiver.updateOne(
      {id: transaction.receiverId},
      {$inc: {walletBalance: receiverInr, earnings: receiverInr}},
    );
  }
  if (agentId && agentInr > 0) {
    await Agent.updateOne({id: agentId}, {$inc: {earnings: agentInr}});
  }
  if (adminInr > 0) {
    await PlatformStats.updateOne(
      {id: 'global'},
      {$inc: {adminEarningsInr: adminInr}, $setOnInsert: {id: 'global'}},
      {upsert: true},
    );
  }

  await EarningLedger.create({
    receiverId: transaction.receiverId,
    callerId: transaction.callerId,
    source: 'gift',
    coins: transaction.receiverCoins,
    amountInr: receiverInr,
    referenceId: transaction.id,
    meta: {
      giftId: transaction.giftId,
      giftName: transaction.giftName,
      quantity: transaction.quantity,
      giftCoins: transaction.totalCoins,
      callId: transaction.callId,
      grossInr: coinsToInr(transaction.totalCoins),
      receiverInr,
      agentInr,
      adminInr,
      agentId: agentId || null,
      split: transaction.split,
      transactionId: transaction.id,
    },
  });

  if (receiverInr > 0) {
    await require('./withdrawalRules.service')
      .ensureEligibility(transaction.receiverId)
      .catch(() => undefined);
  }

  // Refresh weekly-target progress for this receiver (never blocks the gift).
  require('./weeklyTarget.service')
    .syncReceiver(transaction.receiverId)
    .catch(err => console.error('[weeklyTarget.sync]', err?.message || err));

  return {receiverInr, agentInr, adminInr};
}

/** Build the transaction document. The split is computed once here and stored. */
async function buildTransaction({
  callId,
  callerId,
  receiver,
  gift,
  quantity,
  idempotencyKey,
  charge,
}) {
  const percents = await getSettings();
  const agentId = receiver.agentId || null;
  const shares = splitGiftCoins(
    gift.coins * quantity,
    percents,
    Boolean(agentId),
  );

  return {
    id: randomId('GFT'),
    idempotencyKey: idempotencyKey || null,
    callId,
    callerId,
    receiverId: receiver.id,
    agentId,
    giftId: gift.id,
    giftName: gift.name,
    giftEmoji: gift.emoji,
    giftCategory: gift.category,
    unitCoins: gift.coins,
    quantity,
    totalCoins: shares.totalCoins,
    adminCoins: shares.adminCoins,
    receiverCoins: shares.receiverCoins,
    agentCoins: shares.agentCoins,
    split: {
      admin: percents.adminPercent,
      receiver: percents.receiverPercent,
      agent: percents.agentPercent,
    },
    promoCoinsUsed: charge.fromPromo || 0,
    rewardCoinsUsed: charge.fromReward,
    walletCoinsUsed: charge.fromWallet,
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function toTransactionItem(row) {
  return {
    id: row.id,
    callId: row.callId,
    callerId: row.callerId,
    receiverId: row.receiverId,
    agentId: row.agentId,
    giftId: row.giftId,
    giftName: row.giftName,
    giftEmoji: row.giftEmoji,
    giftCategory: row.giftCategory,
    unitCoins: row.unitCoins,
    quantity: row.quantity,
    totalCoins: row.totalCoins,
    adminCoins: row.adminCoins,
    receiverCoins: row.receiverCoins,
    agentCoins: row.agentCoins,
    adminInr: row.adminInr,
    receiverInr: row.receiverInr,
    agentInr: row.agentInr,
    split: row.split,
    creditStatus: row.creditStatus,
    createdAt: row.createdAt,
  };
}

async function listTransactions({
  page = 1,
  limit = 25,
  giftId,
  callerId,
  receiverId,
} = {}) {
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 25));
  const filter = {};
  if (giftId) filter.giftId = String(giftId);
  if (callerId) filter.callerId = String(callerId);
  if (receiverId) filter.receiverId = String(receiverId);

  const [rows, total] = await Promise.all([
    GiftTransaction.find(filter)
      .sort({createdAt: -1})
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    GiftTransaction.countDocuments(filter),
  ]);
  return {
    items: rows.map(toTransactionItem),
    page: pageNum,
    limit: pageSize,
    total,
  };
}

/** Totals for the admin panel: revenue and each party's share. */
async function getSummary() {
  const [totals] = await GiftTransaction.aggregate([
    {
      $group: {
        _id: null,
        transactions: {$sum: 1},
        giftsSent: {$sum: '$quantity'},
        totalCoins: {$sum: '$totalCoins'},
        adminCoins: {$sum: '$adminCoins'},
        receiverCoins: {$sum: '$receiverCoins'},
        agentCoins: {$sum: '$agentCoins'},
        adminInr: {$sum: '$adminInr'},
        receiverInr: {$sum: '$receiverInr'},
        agentInr: {$sum: '$agentInr'},
        failedCredits: {
          $sum: {$cond: [{$eq: ['$creditStatus', 'failed']}, 1, 0]},
        },
      },
    },
  ]);
  const byGift = await GiftTransaction.aggregate([
    {
      $group: {
        _id: '$giftId',
        giftName: {$first: '$giftName'},
        giftsSent: {$sum: '$quantity'},
        totalCoins: {$sum: '$totalCoins'},
      },
    },
    {$sort: {totalCoins: -1}},
    {$limit: 20},
  ]);
  const t = totals || {};
  const round2 = value => Math.round((value || 0) * 100) / 100;
  return {
    transactions: t.transactions || 0,
    giftsSent: t.giftsSent || 0,
    totalCoins: t.totalCoins || 0,
    totalInr: coinsToInr(t.totalCoins || 0),
    adminCoins: t.adminCoins || 0,
    receiverCoins: t.receiverCoins || 0,
    agentCoins: t.agentCoins || 0,
    adminInr: round2(t.adminInr),
    receiverInr: round2(t.receiverInr),
    agentInr: round2(t.agentInr),
    failedCredits: t.failedCredits || 0,
    byGift: byGift.map(row => ({
      giftId: row._id,
      giftName: row.giftName,
      giftsSent: row.giftsSent,
      totalCoins: row.totalCoins,
    })),
    split: await getSettings(),
  };
}

module.exports = {
  MAX_QUANTITY,
  DEFAULT_GIFTS,
  seedDefaultGifts,
  getSettings,
  updateSettings,
  validatePercents,
  splitGiftCoins,
  listActiveGifts,
  findActiveGift,
  resolveMediaUrl,
  normalizeQuantity,
  listAllGifts,
  createGift,
  updateGift,
  deleteGift,
  attachGiftMedia,
  debitCaller,
  refundCaller,
  creditShares,
  buildTransaction,
  toTransactionItem,
  listTransactions,
  getSummary,
};
