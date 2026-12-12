const {ok, fail} = require('../utils/response');
const service = require('../services/agentNotifications.service');

async function listNotifications(req, res) {
  try {
    const agentId = req.auth?.agentId || '';
    const notifications = await service.listForAgent(agentId, req.query || {});
    const unreadCount = await service.unreadCountForAgent(agentId);
    return ok(res, {notifications, unreadCount}, 'Notifications fetched');
  } catch (error) {
    console.error('[agent.listNotifications]', error);
    return fail(res, 'Failed to fetch notifications.', 500);
  }
}

async function unreadCount(req, res) {
  try {
    const count = await service.unreadCountForAgent(req.auth?.agentId || '');
    return ok(res, {unreadCount: count}, 'Unread count fetched');
  } catch (error) {
    console.error('[agent.unreadCount]', error);
    return fail(res, 'Failed to fetch count.', 500);
  }
}

async function markRead(req, res) {
  try {
    const done = await service.markRead(req.auth?.agentId || '', req.params.id);
    if (!done) return fail(res, 'Notification not found or already read.', 404);
    return ok(res, {}, 'Marked as read');
  } catch (error) {
    console.error('[agent.markNotificationRead]', error);
    return fail(res, 'Failed to update notification.', 500);
  }
}

async function markAllRead(req, res) {
  try {
    await service.markAllRead(req.auth?.agentId || '');
    return ok(res, {}, 'All marked as read');
  } catch (error) {
    console.error('[agent.markAllNotificationsRead]', error);
    return fail(res, 'Failed to update notifications.', 500);
  }
}

module.exports = {listNotifications, unreadCount, markRead, markAllRead};
