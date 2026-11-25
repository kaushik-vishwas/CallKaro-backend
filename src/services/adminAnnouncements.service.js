/**
 * Admin announcements & offers: one record per send, plus a notification in
 * every active caller's inbox (blocked callers are skipped).
 */
const Announcement = require('../models/Announcement');
const Caller = require('../models/Caller');
const Notification = require('../models/Notification');
const {getIo} = require('../realtime/io');

const BATCH = 500;

function fail(message) {
  return Object.assign(new Error(message), {status: 400});
}

function publicAnnouncement(doc) {
  return {
    id: doc.id,
    kind: doc.kind,
    title: doc.title,
    body: doc.body,
    recipients: doc.recipients,
    createdAt: doc.createdAt,
  };
}

async function listAnnouncements({limit = 20} = {}) {
  const rows = await Announcement.find()
    .sort({createdAt: -1})
    .limit(Math.min(100, Math.max(1, Number(limit) || 20)))
    .lean();
  return rows.map(publicAnnouncement);
}

async function sendAnnouncement({kind, title, body, adminId = ''}) {
  if (!['announcement', 'offer'].includes(kind)) {
    throw fail('Type must be Announcement or Offer.');
  }
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  if (!cleanTitle || cleanTitle.length > 80) throw fail('Title is required (80 characters max).');
  if (!cleanBody || cleanBody.length > 500) throw fail('Message is required (500 characters max).');

  const record = await Announcement.create({
    kind,
    title: cleanTitle,
    body: cleanBody,
    createdBy: adminId,
  });

  const io = getIo();
  let recipients = 0;
  let lastId = null;
  for (;;) {
    const filter = {isBlocked: {$ne: true}};
    if (lastId) filter._id = {$gt: lastId};
    const callers = await Caller.find(filter, {_id: 1, id: 1})
      .sort({_id: 1})
      .limit(BATCH)
      .lean();
    if (callers.length === 0) break;
    lastId = callers[callers.length - 1]._id;

    const docs = await Notification.insertMany(
      callers.map(caller => ({
        callerId: caller.id,
        receiverId: null,
        audience: 'caller',
        type: kind,
        title: cleanTitle,
        body: cleanBody,
        data: {announcementId: record.id},
      })),
    );
    recipients += docs.length;

    if (io) {
      for (const doc of docs) {
        io.to(`caller:${doc.callerId}`).emit('notification:new', {
          id: doc.id,
          type: doc.type,
          title: doc.title,
          body: doc.body,
          createdAt: doc.createdAt,
        });
      }
    }
  }

  record.recipients = recipients;
  await record.save();
  return publicAnnouncement(record);
}

module.exports = {listAnnouncements, sendAnnouncement};
