const crypto = require('crypto');
const RechargePack = require('../models/RechargePack');

function toItem(pack) {
  return {
    id: pack.id,
    amountInr: pack.amountInr,
    coins: pack.coins,
    status: pack.status,
    createdAt: pack.createdAt,
    updatedAt: pack.updatedAt,
  };
}

function parsePositiveInt(value, label) {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw Object.assign(new Error(`${label} must be a whole number greater than 0.`), {
      status: 400,
    });
  }
  return num;
}

/** Starter packs seeded only when the collection is empty (first run). */
const DEFAULT_PACKS = [
  {amountInr: 200, coins: 5000},
  {amountInr: 400, coins: 10000},
  {amountInr: 800, coins: 22000},
  {amountInr: 1200, coins: 50000},
];

async function seedDefaultPacks() {
  const count = await RechargePack.estimatedDocumentCount();
  if (count > 0) return 0;
  await RechargePack.insertMany(
    DEFAULT_PACKS.map(pack => ({
      id: crypto.randomUUID(),
      ...pack,
      status: 'active',
    })),
  );
  return DEFAULT_PACKS.length;
}

/** Active packs for callers (id, amount, coins), cheapest first. */
async function listActivePacks() {
  const packs = await RechargePack.find({status: 'active'})
    .sort({amountInr: 1})
    .lean();
  return packs.map(pack => ({
    id: pack.id,
    amountInr: pack.amountInr,
    coins: pack.coins,
  }));
}

/** Active pack for an exact rupee amount, or null if none is offered. */
async function findActivePackByAmount(amountInr) {
  const pack = await RechargePack.findOne({amountInr, status: 'active'}).lean();
  return pack ? {id: pack.id, amountInr: pack.amountInr, coins: pack.coins} : null;
}

async function listPacks() {
  const packs = await RechargePack.find().sort({amountInr: 1}).lean();
  return packs.map(toItem);
}

async function createPack({amountInr, coins, status = 'active'}) {
  const pack = await RechargePack.create({
    id: crypto.randomUUID(),
    amountInr: parsePositiveInt(amountInr, 'Amount'),
    coins: parsePositiveInt(coins, 'Coins'),
    status: status === 'inactive' ? 'inactive' : 'active',
  });
  return toItem(pack);
}

async function updatePack(id, {amountInr, coins, status}) {
  const pack = await RechargePack.findOne({id});
  if (!pack) return null;
  if (amountInr !== undefined) pack.amountInr = parsePositiveInt(amountInr, 'Amount');
  if (coins !== undefined) pack.coins = parsePositiveInt(coins, 'Coins');
  if (status !== undefined) pack.status = status === 'inactive' ? 'inactive' : 'active';
  await pack.save();
  return toItem(pack);
}

async function deletePack(id) {
  const result = await RechargePack.deleteOne({id});
  return result.deletedCount > 0;
}

module.exports = {
  seedDefaultPacks,
  listPacks,
  listActivePacks,
  findActivePackByAmount,
  createPack,
  updatePack,
  deletePack,
};
