#!/usr/bin/env node
/**
 * FLUSH: removes all activity and history data, keeping:
 *   - accounts: admins, agents, callers, receivers (their counters and balances are reset to 0)
 *   - plans, settings and offers: VIP plans, platform/push/gift settings, call rates,
 *     gift catalogue, recharge packs and offers, reward campaigns, weekly target setup
 *
 * Everything else is deleted: calls, gifts sent, chats, earnings and ledgers, orders,
 * withdrawals, notifications, announcements, sessions, device tokens, follows,
 * reports, support tickets, push queue, failure events and similar records.
 *
 * Deletes cannot be undone. Dry run by default; pass --yes to apply.
 *
 *   node scripts/flush-keep-accounts-and-config.js        # dry run (shows what would go)
 *   node scripts/flush-keep-accounts-and-config.js --yes  # apply
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--yes');

// Collections that stay as they are (accounts and plans/settings/offers).
const KEEP = new Set([
  // accounts
  'admins',
  'agents',
  'callers',
  'receivers',
  // plans, settings, offers
  'vipplans',
  'platformsettings',
  'platform_stats',
  'callrates',
  'giftsettings',
  'gifts',
  'rechargepacks',
  'rechargeoffers',
  'rechargeoffersettings',
  'pushsettings',
  'rewardcampaigns',
  'weeklytargets',
]);

// Counters, balances and live-status fields reset on the kept accounts.
const RESET_ON_ACCOUNTS = {
  receivers: {
    earnings: 0, walletBalance: 0, pendingEarnings: 0, lockedBalanceInr: 0,
    totalCalls: 0, answeredCalls: 0, missedCalls: 0, totalHours: 0,
    onlineMinutes: 0, peakOnlineMinutes: 0, isOnline: false, onlineStartedAt: null,
    busyStartedAt: null, chatLastSeenAt: null, dailyEngagementMinutes: 0,
    dailyEngagementDate: null, profileViews: 0, followers: 0,
  },
  agents: {earnings: 0},
  callers: {
    coins: 0, rewardCoins: 0, promoCoins: 0, rewardCoinsDate: null,
    lifetimeTalkSeconds: 0, lifetimeRechargedCoins: 0, welcomeTalkMinutes: 0,
    welcomeTalkClaimed: false, claimedTalkMilestones: [], notifiedTalkMilestones: [],
    dailyCheckInClaimedDates: [], vipPlan: null, vipExpiresAt: null,
    vipExpiringNoticeFor: null, vipExpiredNoticeFor: null, chatLastSeenAt: null,
  },
  platform_stats: {adminEarningsInr: 0},
};

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  console.log(`DATABASE: ${db.databaseName}`);
  console.log(`MODE: ${APPLY ? 'APPLY (deleting and resetting)' : 'DRY RUN (nothing will change; add --yes to apply)'}`);

  const names = (await db.listCollections().toArray()).map(c => c.name);
  const toDelete = names.filter(n => !KEEP.has(n) && !n.startsWith('system.'));

  console.log('\nDelete (all records):');
  for (const name of toDelete) {
    console.log(`  ${name.padEnd(30)} ${await db.collection(name).countDocuments({})}`);
  }
  console.log('\nKeep (records stay):');
  for (const name of names.filter(n => KEEP.has(n))) {
    console.log(`  ${name.padEnd(30)} ${await db.collection(name).countDocuments({})}`);
  }
  console.log('\nReset to 0 / empty on kept accounts:', Object.keys(RESET_ON_ACCOUNTS).join(', '));

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --yes to apply.');
    await mongoose.disconnect();
    return;
  }

  console.log('\nApplying...');
  for (const name of toDelete) {
    const res = await db.collection(name).deleteMany({});
    console.log(`  deleted ${name}: ${res.deletedCount}`);
  }
  for (const [name, fields] of Object.entries(RESET_ON_ACCOUNTS)) {
    const res = await db.collection(name).updateMany({}, {$set: fields});
    console.log(`  reset ${name}: ${res.modifiedCount} record(s)`);
  }
  console.log('Done.');
  await mongoose.disconnect();
})().catch(err => {
  console.error('ERROR', err.message || err);
  process.exit(1);
});
