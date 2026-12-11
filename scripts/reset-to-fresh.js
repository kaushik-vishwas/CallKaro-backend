#!/usr/bin/env node
/**
 * Resets the live database to a fresh start: no calls, gifts, earnings,
 * revenue, orders or chats yet. Accounts and settings are kept.
 *
 * Dry run by default (prints what would change). Pass --yes to apply.
 * No backup is made, and the deletes cannot be undone.
 *
 * Usage (from CallKaro-backend):
 *   node scripts/reset-to-fresh.js        # dry run
 *   node scripts/reset-to-fresh.js --yes  # apply
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--yes');

// Transaction and activity records to delete entirely.
const DELETE_COLLECTIONS = [
  'calls',
  'call_queue',
  'receiver_online_sessions',
  'earning_ledger',
  'earningledgers',
  'gifttransactions',
  'orders',
  'rechargeofferattempts',
  'campaignenrollments',
  'campaignclaims',
  'withdrawals',
  'withdrawal_holds',
  'weeklytargetprogresses',
  'pushdeliveries',
  'conversations',
  'messages',
  'chat_blocks',
];

// Counters and balances to set to 0 on every record.
const ZERO_FIELDS = {
  receivers: {
    earnings: 0, walletBalance: 0, pendingEarnings: 0, lockedBalanceInr: 0,
    totalCalls: 0, answeredCalls: 0, missedCalls: 0, totalHours: 0,
    onlineMinutes: 0, peakOnlineMinutes: 0,
  },
  agents: {earnings: 0},
  callers: {
    coins: 0, rewardCoins: 0, promoCoins: 0, rewardCoinsDate: null,
    lifetimeTalkSeconds: 0, lifetimeRechargedCoins: 0, welcomeTalkMinutes: 0,
    welcomeTalkClaimed: false, claimedTalkMilestones: [], notifiedTalkMilestones: [],
    dailyCheckInClaimedDates: [], vipPlan: null, vipExpiresAt: null,
    vipExpiringNoticeFor: null, vipExpiredNoticeFor: null,
  },
  platform_stats: {adminEarningsInr: 0},
};

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI, {serverSelectionTimeoutMS: 5000});
  const db = mongoose.connection.db;
  console.log(APPLY ? 'MODE: APPLY (changes will be made)' : 'MODE: DRY RUN (nothing will change; add --yes to apply)');

  console.log('\nRecords to delete:');
  for (const name of DELETE_COLLECTIONS) {
    console.log(`  ${name.padEnd(28)} ${await db.collection(name).countDocuments({})}`);
  }

  console.log('\nCounters to reset to 0:');
  for (const [name, fields] of Object.entries(ZERO_FIELDS)) {
    const nonZero = await db.collection(name).countDocuments({
      $or: Object.keys(fields).map(k => ({[k]: {$nin: [null, 0, false, []]}})),
    });
    console.log(`  ${name.padEnd(28)} ${nonZero} record(s) with a non-zero value`);
  }

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --yes to apply.');
    await mongoose.disconnect();
    return;
  }

  console.log('\nApplying...');
  for (const [name, fields] of Object.entries(ZERO_FIELDS)) {
    const r = await db.collection(name).updateMany({}, {$set: fields});
    console.log(`  zeroed ${name}: ${r.modifiedCount} record(s)`);
  }
  for (const name of DELETE_COLLECTIONS) {
    const r = await db.collection(name).deleteMany({});
    console.log(`  deleted ${name}: ${r.deletedCount}`);
  }

  console.log('\nVerify:');
  const rec = await db.collection('receivers').aggregate([{$group: {_id: null, e: {$sum: '$earnings'}, w: {$sum: '$walletBalance'}, c: {$sum: '$totalCalls'}}}]).toArray();
  console.log('  receivers earnings/wallet/calls:', JSON.stringify(rec[0] || {}));
  console.log('  admin earnings:', JSON.stringify(await db.collection('platform_stats').find({}).project({adminEarningsInr: 1}).toArray()));
  for (const name of DELETE_COLLECTIONS) {
    const n = await db.collection(name).countDocuments({});
    if (n) console.log(`  WARNING: ${name} still has ${n}`);
  }
  console.log('Done.');
  await mongoose.disconnect();
})().catch(err => {
  console.error('Failed:', err.message);
  process.exit(1);
});
