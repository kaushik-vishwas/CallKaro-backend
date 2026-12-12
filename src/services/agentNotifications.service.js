const AgentNotification = require('../models/AgentNotification');

function publicNotification(doc) {
  const row = doc.toObject ? doc.toObject() : doc;
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    data: row.data || {},
    read: Boolean(row.readAt),
    createdAt: row.createdAt,
  };
}

/** Called when admin assigns a compliance case to this agent. */
async function notifyCaseAssigned({agentId, caseCode, reason = '', note = ''}) {
  if (!agentId) return null;
  const detail = [reason, note].filter(Boolean).join(' - ');
  return AgentNotification.create({
    agentId,
    type: 'compliance_assigned',
    title: 'Compliance case assigned',
    body: `Case ${caseCode} was assigned to you${detail ? `: ${detail}` : '.'}`,
    data: {caseCode, reason, note},
  });
}

async function listForAgent(agentId, {limit = 30} = {}) {
  const rows = await AgentNotification.find({agentId})
    .sort({createdAt: -1})
    .limit(Math.min(100, Math.max(1, Number(limit) || 30)));
  return rows.map(publicNotification);
}

async function unreadCountForAgent(agentId) {
  return AgentNotification.countDocuments({agentId, readAt: null});
}

async function markRead(agentId, notificationId) {
  const res = await AgentNotification.updateOne(
    {id: notificationId, agentId, readAt: null},
    {$set: {readAt: new Date()}},
  );
  return res.matchedCount === 1 || res.modifiedCount === 1;
}

async function markAllRead(agentId) {
  await AgentNotification.updateMany(
    {agentId, readAt: null},
    {$set: {readAt: new Date()}},
  );
}

module.exports = {
  notifyCaseAssigned,
  listForAgent,
  unreadCountForAgent,
  markRead,
  markAllRead,
};
