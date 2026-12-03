/**
 * Deleting a receiver removes everything that belongs to them: calls, queue,
 * chats and messages, earnings ledger, withdrawals, follows, gifts,
 * notifications, online sessions, support tickets, push and activity rows,
 * and their photos. Agent and admin earnings counters are reduced by the
 * shares that came from this receiver, so totals stay in step with the ledger.
 *
 * Use deleteReceiverCascade(id, {dryRun: true}) to preview the counts first.
 */
const Receiver = require('../models/Receiver');
const Agent = require('../models/Agent');
const PlatformStats = require('../models/PlatformStats');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const EarningLedger = require('../models/EarningLedger');
const storageService = require('./storage.service');

// Collections keyed by receiverId.
const RECEIVER_SCOPED = [
  ['Call', require('../models/Call')],
  ['CallQueue', require('../models/CallQueue')],
  ['EarningLedger', EarningLedger],
  ['Follow', require('../models/Follow')],
  ['GiftTransaction', require('../models/GiftTransaction')],
  ['Notification', require('../models/Notification')],
  ['ProfileView', require('../models/ProfileView')],
  ['PushDelivery', require('../models/PushDelivery')],
  ['ReceiverOnlineSession', require('../models/ReceiverOnlineSession')],
  ['SupportTicket', require('../models/SupportTicket').SupportTicket],
  ['Withdrawal', require('../models/Withdrawal')],
  ['WithdrawalHold', require('../models/WithdrawalHold')],
  ['Conversation', Conversation],
];

// Collections keyed by userId, where the receiver's own app id is used.
const USER_SCOPED = [
  ['PushDeviceToken', require('../models/PushDeviceToken')],
  ['UserActiveDay', require('../models/UserActiveDay')],
  ['AppSession', require('../models/AppSession')],
];

const FIELD = {
  Conversation: 'receiverId',
};

async function countsFor(receiverId, conversationIds) {
  const counts = {};
  for (const [name, model] of RECEIVER_SCOPED) {
    counts[name] = await model.countDocuments({receiverId});
  }
  for (const [name, model] of USER_SCOPED) {
    counts[name] = await model.countDocuments({userId: receiverId});
  }
  counts.Message = conversationIds.length
    ? await Message.countDocuments({conversationId: {$in: conversationIds}})
    : 0;
  return counts;
}

async function deleteReceiverCascade(receiverId, {dryRun = false} = {}) {
  const receiver = await Receiver.findOne({id: receiverId}).lean();
  if (!receiver) return {ok: false, message: 'Receiver not found.'};

  const conversations = await Conversation.find({receiverId}).select('id').lean();
  const conversationIds = conversations.map(c => c.id).filter(Boolean);

  const [ledgerSums] = await EarningLedger.aggregate([
    {$match: {receiverId, source: {$ne: 'withdrawal'}}},
    {
      $group: {
        _id: null,
        agent: {$sum: {$ifNull: ['$meta.agentInr', 0]}},
        admin: {$sum: {$ifNull: ['$meta.adminInr', 0]}},
      },
    },
  ]);
  const agentShare = Number(ledgerSums?.agent) || 0;
  const adminShare = Number(ledgerSums?.admin) || 0;

  const photos = Array.isArray(receiver.photos) ? receiver.photos : [];
  const photoKeys = photos.filter(p => p && !/^https?:\/\//i.test(p));

  const counts = await countsFor(receiverId, conversationIds);
  const report = {
    receiverId,
    name: receiver.name || '',
    counts: {...counts, Receiver: 1},
    photos: {total: photos.length, deletableFromStorage: photoKeys.length},
    agentEarningsReduced: agentShare,
    adminEarningsReduced: adminShare,
  };

  if (dryRun) return {ok: true, dryRun: true, ...report};

  // Dependent data first, the receiver document last.
  if (conversationIds.length) {
    await Message.deleteMany({conversationId: {$in: conversationIds}});
  }
  for (const [, model] of RECEIVER_SCOPED) {
    await model.deleteMany({[FIELD[model.modelName] || 'receiverId']: receiverId});
  }
  for (const [, model] of USER_SCOPED) {
    await model.deleteMany({userId: receiverId});
  }

  if (receiver.agentId && agentShare > 0) {
    await Agent.updateOne({id: receiver.agentId}, {$inc: {earnings: -agentShare}});
  }
  if (adminShare > 0) {
    await PlatformStats.updateOne({id: 'global'}, {$inc: {adminEarningsInr: -adminShare}});
  }

  let photosDeleted = 0;
  for (const key of photoKeys) {
    try {
      await storageService.deleteFile(key);
      photosDeleted += 1;
    } catch {
      // Keep going: a missing object should not block removing the receiver.
    }
  }

  await Receiver.deleteOne({id: receiverId});
  return {ok: true, dryRun: false, ...report, photosDeleted};
}

/** Counts rows in receiver-keyed collections whose receiver no longer exists. */
async function findOrphans() {
  const existing = await Receiver.distinct('id');
  const result = {};
  for (const [name, model] of RECEIVER_SCOPED) {
    const n = await model.countDocuments({receiverId: {$nin: existing}});
    if (n) result[name] = n;
  }
  return result;
}

/**
 * Deletes rows in receiver-keyed collections whose receiver no longer exists.
 * Only receiverId is used: userId holds caller ids, which must never be touched here.
 */
async function deleteOrphans() {
  const existing = await Receiver.distinct('id');
  const result = {};
  for (const [name, model] of RECEIVER_SCOPED) {
    const r = await model.deleteMany({receiverId: {$nin: existing}});
    if (r.deletedCount) result[name] = r.deletedCount;
  }
  return result;
}

module.exports = {deleteReceiverCascade, findOrphans, deleteOrphans};
