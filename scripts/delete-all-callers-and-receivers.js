#!/usr/bin/env node
/**
 * Deletes ALL callers and ALL receivers, together with everything that
 * belongs to them: calls, queues, chats and messages, earnings ledger rows,
 * gifts, follows, notifications, support tickets, push and activity rows,
 * sessions, recharge orders, and receiver photos in storage.
 *
 * Agents, admins and app configuration (gifts, call rates, VIP plans,
 * recharge packs, platform and push settings, reward campaigns) are kept.
 *
 * Irreversible. Take a backup first. Dry run by default; pass --yes to apply.
 *
 *   node scripts/delete-all-callers-and-receivers.js        # dry run (reads only)
 *   node scripts/delete-all-callers-and-receivers.js --yes  # apply
 */
require('dotenv').config({path: require('path').join(__dirname, '..', '.env')});
const mongoose = require('mongoose');

const Caller = require('../src/models/Caller');
const Receiver = require('../src/models/Receiver');
const AccountIndex = require('../src/models/AccountIndex');
const Conversation = require('../src/models/Conversation');
const Message = require('../src/models/Message');
const Call = require('../src/models/Call');
const CallQueue = require('../src/models/CallQueue');
const CallerOnlineSession = require('../src/models/CallerOnlineSession');
const CallerPushQueue = require('../src/models/CallerPushQueue');
const CampaignClaim = require('../src/models/CampaignClaim');
const CampaignEnrollment = require('../src/models/CampaignEnrollment');
const EarningLedger = require('../src/models/EarningLedger');
const Follow = require('../src/models/Follow');
const GiftTransaction = require('../src/models/GiftTransaction');
const Notification = require('../src/models/Notification');
const Order = require('../src/models/Order');
const ProfileView = require('../src/models/ProfileView');
const PushDelivery = require('../src/models/PushDelivery');
const PushDeviceToken = require('../src/models/PushDeviceToken');
const RechargeOfferAttempt = require('../src/models/RechargeOfferAttempt');
const {SupportTicket} = require('../src/models/SupportTicket');
const AppSession = require('../src/models/AppSession');
const UserActiveDay = require('../src/models/UserActiveDay');
const {deleteReceiverCascade, findOrphans, deleteOrphans} = require('../src/services/receiverCleanup.service');

const APPLY = process.argv.includes('--yes');

// Caller-owned rows, matched on callerId.
const BY_CALLER_ID = [
  ['Call', Call],
  ['CallQueue', CallQueue],
  ['CallerOnlineSession', CallerOnlineSession],
  ['CallerPushQueue', CallerPushQueue],
  ['CampaignClaim', CampaignClaim],
  ['CampaignEnrollment', CampaignEnrollment],
  ['EarningLedger', EarningLedger],
  ['Follow', Follow],
  ['GiftTransaction', GiftTransaction],
  ['Notification', Notification],
  ['ProfileView', ProfileView],
  ['PushDelivery', PushDelivery],
  ['PushDeviceToken', PushDeviceToken],
  ['RechargeOfferAttempt', RechargeOfferAttempt],
  ['SupportTicket', SupportTicket],
];

// Caller-owned rows, matched on userId (the caller's app id).
const BY_USER_ID = [
  ['Order', Order],
  ['AppSession', AppSession],
  ['UserActiveDay', UserActiveDay],
];

async function callerScopedCounts(callerIds) {
  const counts = {};
  for (const [name, model] of BY_CALLER_ID) {
    const n = await model.countDocuments({callerId: {$in: callerIds}});
    if (n) counts[name] = n;
  }
  for (const [name, model] of BY_USER_ID) {
    const n = await model.countDocuments({userId: {$in: callerIds}});
    if (n) counts[name] = n;
  }
  const conversationIds = (await Conversation.find({callerId: {$in: callerIds}}).select('id').lean())
    .map(c => c.id)
    .filter(Boolean);
  const msgs = conversationIds.length
    ? await Message.countDocuments({conversationId: {$in: conversationIds}})
    : 0;
  if (msgs) counts.Message = msgs;
  const convs = conversationIds.length;
  if (convs) counts.Conversation = convs;
  return {counts, conversationIds};
}

(async () => {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set in .env');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  console.log(`DATABASE: ${db.databaseName}`);
  console.log(`MODE: ${APPLY ? 'APPLY (deleting)' : 'DRY RUN (nothing will change; add --yes to apply)'}`);

  const receiverIds = await Receiver.distinct('id');
  const callerIds = await Caller.distinct('id');
  console.log(`\nReceivers to delete: ${receiverIds.length}`);
  console.log(`Callers to delete:   ${callerIds.length}`);

  // Receiver side: preview every receiver's cascade (read-only).
  const receiverPreview = {};
  for (const id of receiverIds) {
    const r = await deleteReceiverCascade(id, {dryRun: true});
    if (!r.ok) continue;
    for (const [k, v] of Object.entries(r.counts)) {
      receiverPreview[k] = (receiverPreview[k] || 0) + v;
    }
    receiverPreview.photosToDeleteFromStorage =
      (receiverPreview.photosToDeleteFromStorage || 0) + r.photos.deletableFromStorage;
  }
  const orphans = await findOrphans();
  const {counts: callerCounts} = await callerScopedCounts(callerIds);
  const accountIndexCount = await AccountIndex.countDocuments({role: {$in: ['caller', 'receiver']}});

  console.log('\nReceiver-related rows (including receivers and their data):');
  for (const [k, v] of Object.entries(receiverPreview)) console.log(`  ${k.padEnd(30)} ${v}`);
  if (Object.keys(orphans).length) {
    console.log('Leftover rows of already-deleted receivers:');
    for (const [k, v] of Object.entries(orphans)) console.log(`  ${k.padEnd(30)} ${v}`);
  }
  console.log('\nCaller-related rows:');
  for (const [k, v] of Object.entries(callerCounts)) console.log(`  ${k.padEnd(30)} ${v}`);
  console.log(`  ${'Caller'.padEnd(30)} ${callerIds.length}`);
  console.log(`  ${'AccountIndex (caller/receiver)'.padEnd(30)} ${accountIndexCount}`);

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --yes to apply.');
    await mongoose.disconnect();
    return;
  }

  console.log('\nApplying...');

  // 1. Receivers: full cascade per receiver (messages, ledger, photos, agent/admin earnings).
  let receiversDeleted = 0;
  for (const id of receiverIds) {
    const r = await deleteReceiverCascade(id, {dryRun: false});
    if (r.ok) receiversDeleted += 1;
  }
  console.log(`  receivers deleted: ${receiversDeleted}`);
  const orphanResult = await deleteOrphans();
  if (Object.keys(orphanResult).length) console.log('  leftover receiver rows deleted:', orphanResult);

  // 2. Callers: messages and conversations first, then caller-owned rows.
  const {conversationIds} = await callerScopedCounts(callerIds);
  if (conversationIds.length) {
    const m = await Message.deleteMany({conversationId: {$in: conversationIds}});
    console.log(`  deleted Message: ${m.deletedCount}`);
  }
  const c = await Conversation.deleteMany({callerId: {$in: callerIds}});
  console.log(`  deleted Conversation: ${c.deletedCount}`);

  for (const [name, model] of BY_CALLER_ID) {
    const r = await model.deleteMany({callerId: {$in: callerIds}});
    if (r.deletedCount) console.log(`  deleted ${name}: ${r.deletedCount}`);
  }
  for (const [name, model] of BY_USER_ID) {
    const r = await model.deleteMany({userId: {$in: callerIds}});
    if (r.deletedCount) console.log(`  deleted ${name}: ${r.deletedCount}`);
  }

  const cr = await Caller.deleteMany({id: {$in: callerIds}});
  console.log(`  deleted Caller: ${cr.deletedCount}`);

  // 3. Unified account index entries for both roles.
  const ai = await AccountIndex.deleteMany({role: {$in: ['caller', 'receiver']}});
  console.log(`  deleted AccountIndex: ${ai.deletedCount}`);

  // Final check: nothing left for these roles.
  const left = {
    receivers: await Receiver.countDocuments({}),
    callers: await Caller.countDocuments({}),
  };
  console.log('\nRemaining:', JSON.stringify(left));
  console.log('Done.');
  await mongoose.disconnect();
})().catch(err => {
  console.error('ERROR', err.message || err);
  process.exit(1);
});
