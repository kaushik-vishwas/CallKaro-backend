const AdminNotification = require('../models/AdminNotification');
const Agent = require('../models/Agent');

function publicNotification(doc, adminId) {
  const row = doc.toObject ? doc.toObject() : doc;
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    receiverId: row.receiverId || null,
    agentId: row.agentId || null,
    read: (row.readBy || []).includes(adminId),
    createdAt: row.createdAt,
  };
}

/**
 * Called when an agent approves a receiver (the admin's next step).
 * Only the agent's approval transition calls this, so a notice is created once.
 */
async function notifyReceiverAgentApproved({receiver, agentId}) {
  const agent = agentId
    ? await Agent.findOne({id: agentId}).select('name').lean()
    : null;
  const agentName = agent?.name || 'An agent';
  const receiverName = receiver.name || 'a receiver';
  return AdminNotification.create({
    type: 'receiver_agent_approved',
    title: 'Agent approved a receiver',
    body: `${agentName} approved ${receiverName}. Your approval is next.`,
    receiverId: receiver.id,
    agentId: agentId || null,
    data: {receiverName, agentName},
  });
}

async function listForAdmin(adminId, {limit = 30} = {}) {
  const rows = await AdminNotification.find({})
    .sort({createdAt: -1})
    .limit(Math.min(100, Math.max(1, Number(limit) || 30)));
  return rows.map(row => publicNotification(row, adminId));
}

async function unreadCountForAdmin(adminId) {
  return AdminNotification.countDocuments({readBy: {$ne: adminId}});
}

async function markRead(adminId, notificationId) {
  const res = await AdminNotification.updateOne(
    {id: notificationId, readBy: {$ne: adminId}},
    {$push: {readBy: adminId}},
  );
  return res.matchedCount === 1 || res.modifiedCount === 1;
}

async function markAllRead(adminId) {
  await AdminNotification.updateMany(
    {readBy: {$ne: adminId}},
    {$push: {readBy: adminId}},
  );
}

module.exports = {
  notifyReceiverAgentApproved,
  listForAdmin,
  unreadCountForAdmin,
  markRead,
  markAllRead,
};
