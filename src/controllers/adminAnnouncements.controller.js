const {ok, fail} = require('../utils/response');
const announcementsService = require('../services/adminAnnouncements.service');

async function listAnnouncements(req, res) {
  try {
    const announcements = await announcementsService.listAnnouncements(req.query || {});
    return ok(res, {announcements}, 'Announcements fetched');
  } catch (error) {
    console.error('[admin.listAnnouncements]', error);
    return fail(res, 'Failed to fetch announcements.', 500);
  }
}

async function sendAnnouncement(req, res) {
  try {
    const announcement = await announcementsService.sendAnnouncement({
      ...(req.body || {}),
      adminId: req.auth?.adminId || '',
    });
    return ok(res, {announcement}, 'Sent to callers', 201);
  } catch (error) {
    console.error('[admin.sendAnnouncement]', error);
    return fail(res, error.message || 'Failed to send.', error.status || 500);
  }
}

module.exports = {listAnnouncements, sendAnnouncement};
