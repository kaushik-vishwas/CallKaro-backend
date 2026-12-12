#!/usr/bin/env node
/**
 * Wipes all callers, receivers, agents and their activity data, keeping
 * admin accounts and the app's configuration (gift catalog, call rates,
 * VIP plans, recharge packs/offers, platform and push settings, reward
 * campaigns). Irreversible: take a backup first.
 *
 * Dry run by default. Pass --yes to apply.
 *
 *   node scripts/wipe-accounts-keep-admins.js        # dry run
 *   node scripts/wipe-accounts-keep-admins.js --yes  # apply
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--yes');

// Kept as they are: admin accounts and configuration the apps depend on.
const KEEP = new Set([
  'admins',
  'platformsettings',
  'platform_stats',
  'callrates',
  'giftsettings',
  'gifts',
  'vipplans',
  'rechargepacks',
  'rechargeoffersettings',
  'rechargeoffers',
  'pushsettings',
  'rewardcampaigns',
  'system.indexes',
]);

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  console.log(`DATABASE: ${db.databaseName}`);
  console.log(`MODE: ${APPLY ? 'APPLY (deleting)' : 'DRY RUN (nothing will change; add --yes to apply)'}`);

  const names = (await db.listCollections().toArray()).map(c => c.name);
  const toWipe = names.filter(n => !KEEP.has(n) && !n.startsWith('system.'));
  const plan = [];
  for (const name of toWipe) {
    const count = await db.collection(name).countDocuments({});
    plan.push({name, count});
  }

  console.log('\nCollections to wipe:');
  for (const row of plan) console.log(`  ${row.name.padEnd(30)} ${row.count}`);
  console.log('\nKept:', [...KEEP].filter(n => names.includes(n)).join(', '));

  if (APPLY) {
    console.log('\nApplying...');
    for (const row of plan) {
      const res = await db.collection(row.name).deleteMany({});
      console.log(`  deleted ${row.name}: ${res.deletedCount}`);
    }
    console.log('Done.');
  } else {
    console.log('\nDry run complete. Re-run with --yes to apply.');
  }
  await mongoose.disconnect();
})().catch(err => {
  console.error('ERROR', err.message || err);
  process.exit(1);
});
