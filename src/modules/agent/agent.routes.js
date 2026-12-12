const express = require('express');
const {agentAuthRequired} = require('../../middleware/auth');
const agentController = require('../../controllers/agent.controller');

const router = express.Router();

router.post('/login', agentController.login);

router.get('/me', agentAuthRequired, agentController.me);
router.get('/call-rates', agentAuthRequired, agentController.callRates);
router.patch('/profile', agentAuthRequired, agentController.updateProfile);
router.post('/update-password', agentAuthRequired, agentController.updatePassword);
router.get('/analytics', agentAuthRequired, agentController.analytics);

const agentNotificationsController = require('../../controllers/agentNotifications.controller');
router.get('/notifications', agentAuthRequired, agentNotificationsController.listNotifications);
router.get('/notifications/unread-count', agentAuthRequired, agentNotificationsController.unreadCount);
router.post('/notifications/read-all', agentAuthRequired, agentNotificationsController.markAllRead);
router.post('/notifications/:id/read', agentAuthRequired, agentNotificationsController.markRead);

router.get('/receivers/stats', agentAuthRequired, agentController.receiverStats);
router.get(
  '/receivers/credentials',
  agentAuthRequired,
  agentController.listCredentials,
);
router.get(
  '/receivers/pending',
  agentAuthRequired,
  agentController.listPendingApprovals,
);
router.get('/receivers', agentAuthRequired, agentController.listReceivers);
router.post('/receivers', agentAuthRequired, agentController.createReceiver);
router.get('/receivers/:id', agentAuthRequired, agentController.getReceiver);
router.patch(
  '/receivers/:id/proxy-profile',
  agentAuthRequired,
  agentController.updateProxyProfile,
);
router.post(
  '/receivers/:id/submit-for-review',
  agentAuthRequired,
  agentController.submitForReview,
);
router.get(
  '/receivers/:id/credentials',
  agentAuthRequired,
  agentController.getCredentials,
);

router.post(
  '/receivers/:id/approve',
  agentAuthRequired,
  agentController.approveReceiver,
);
router.post(
  '/receivers/:id/reject',
  agentAuthRequired,
  agentController.rejectReceiver,
);

module.exports = router;
