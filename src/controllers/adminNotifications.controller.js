const {ok, fail} = require('../utils/response');
const service = require('../services/adminNotifications.service');

async function listNotifications(req, res) {
  try {
    const notifications = await service.listForAdmin(req.auth?.adminId || '', req.query || {});
    const unreadCount = await service.unreadCountForAdmin(req.auth?.adminId || '');
    return ok(res, {notifications, unreadCount}, 'Notifications fetched');
  } catch (error) {
    console.error('[admin.listNotifications]', error);
    return fail(res, 'Failed to fetch notifications.', 500);
  }
}

async function unreadCount(req, res) {
  try {
    const count = await service.unreadCountForAdmin(req.auth?.adminId || '');
    return ok(res, {unreadCount: count}, 'Unread count fetched');
  } catch (error) {
    console.error('[admin.unreadCount]', error);
    return fail(res, 'Failed to fetch count.', 500);
  }
}

async function markRead(req, res) {
  try {
    const done = await service.markRead(req.auth?.adminId || '', req.params.id);
    if (!done) return fail(res, 'Notification not found or already read.', 404);
    return ok(res, {}, 'Marked as read');
  } catch (error) {
    console.error('[admin.markNotificationRead]', error);
    return fail(res, 'Failed to update notification.', 500);
  }
}

async function markAllRead(req, res) {
  try {
    await service.markAllRead(req.auth?.adminId || '');
    return ok(res, {}, 'All marked as read');
  } catch (error) {
    console.error('[admin.markAllNotificationsRead]', error);
    return fail(res, 'Failed to update notifications.', 500);
  }
}

module.exports = {listNotifications, unreadCount, markRead, markAllRead};
