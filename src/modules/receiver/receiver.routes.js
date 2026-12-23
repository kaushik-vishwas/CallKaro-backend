const express = require('express');
const receiverController = require('../../controllers/receiver.controller');
const pushController = require('../../controllers/pushNotification.controller');
const {receiverAuthRequired} = require('../../middleware/auth');
const {requireActiveReceiver, resolveOwnOnboardingToken} = require('../../middleware/receiverGate');
const {uploadAudio, handleMulterError} = require('../../middleware/upload');

const router = express.Router();

router.post('/login', receiverController.login);
router.get('/me', receiverAuthRequired, receiverController.me);
router.get(
  '/weekly-target',
  receiverAuthRequired,
  requireActiveReceiver,
  require('../../controllers/weeklyTarget.controller').receiverView,
);
router.get('/profile', receiverAuthRequired, receiverController.getProfile);
router.patch('/profile', receiverAuthRequired, receiverController.updateProfile);
router.patch('/online', receiverAuthRequired, requireActiveReceiver, receiverController.setOnline);
router.post('/presence/ping', receiverAuthRequired, requireActiveReceiver, receiverController.presencePing);
router.post('/logout', receiverAuthRequired, receiverController.logout);
router.post('/push/devices', receiverAuthRequired, pushController.registerReceiverDevice);
router.post('/push/devices/unregister', receiverAuthRequired, pushController.unregisterReceiverDevice);
router.get(
  '/notification-preferences',
  receiverAuthRequired,
  receiverController.getNotificationPreferences,
);
router.patch(
  '/notification-preferences',
  receiverAuthRequired,
  receiverController.updateNotificationPreferences,
);
router.post(
  '/request-deletion',
  receiverAuthRequired,
  receiverController.requestAccountDeletion,
);
router.post(
  '/update-password',
  receiverAuthRequired,
  receiverController.updatePassword,
);

router.get(
  '/support/categories',
  receiverAuthRequired,
  receiverController.listSupportCategories,
);
router.get(
  '/support/tickets',
  receiverAuthRequired,
  receiverController.listSupportTickets,
);
router.post(
  '/support/tickets',
  receiverAuthRequired,
  receiverController.createSupportTicket,
);
router.get(
  '/support/tickets/:ticketId',
  receiverAuthRequired,
  receiverController.getSupportTicket,
);

router.get(
  '/leaderboard',
  receiverAuthRequired,
  receiverController.getLeaderboard,
);
router.get(
  '/rank-tips',
  receiverAuthRequired,
  receiverController.getRankTips,
);
router.get(
  '/analytics',
  receiverAuthRequired,
  requireActiveReceiver,
  receiverController.getAnalytics,
);

router.get('/wallet', receiverAuthRequired, requireActiveReceiver, receiverController.getWallet);
router.get('/bank', receiverAuthRequired, receiverController.getBank);
router.patch('/bank', receiverAuthRequired, receiverController.updateBank);
router.post(
  '/withdrawals',
  receiverAuthRequired,
  requireActiveReceiver,
  receiverController.createWithdrawal,
);
router.get(
  '/withdrawals/:id',
  receiverAuthRequired,
  requireActiveReceiver,
  receiverController.getWithdrawal,
);
router.post(
  '/withdrawals/:id/verify-otp',
  receiverAuthRequired,
  requireActiveReceiver,
  receiverController.verifyWithdrawalOtp,
);
router.post(
  '/withdrawals/:id/resend-otp',
  receiverAuthRequired,
  requireActiveReceiver,
  receiverController.resendWithdrawalOtp,
);

// Login gate (agent code, then voice gender check). Runs once per login.
const loginGateController = require('./loginGate.controller');
router.get('/login-gate', receiverAuthRequired, loginGateController.status);
router.post('/login-gate/agent-code', receiverAuthRequired, loginGateController.agentCode);
router.post('/login-gate/gender', receiverAuthRequired, uploadAudio, handleMulterError, loginGateController.gender);

// Self-registration (Phase 2). Authenticated by the registration token only.
const receiverRegistrationController = require('./receiverRegistration.controller');
router.post('/registration/agent-code', receiverRegistrationController.validateCode);
router.post('/registration/complete', receiverRegistrationController.complete);

// App-facing onboarding (Phase 2). Signed in; the onboarding token stays server-side.
// The existing handlers run unchanged; resolveOwnOnboardingToken supplies the token.
router.get('/onboarding', receiverAuthRequired, resolveOwnOnboardingToken, receiverController.getOnboarding);
router.put('/onboarding', receiverAuthRequired, resolveOwnOnboardingToken, receiverController.saveOnboarding);
router.post(
  '/onboarding/audio-verify',
  receiverAuthRequired,
  resolveOwnOnboardingToken,
  uploadAudio,
  handleMulterError,
  receiverController.verifyAudio,
);
router.post('/onboarding/submit', receiverAuthRequired, resolveOwnOnboardingToken, receiverController.submitOnboarding);
router.post('/onboarding/retry', receiverAuthRequired, resolveOwnOnboardingToken, receiverController.retryOnboarding);

router.get('/onboard/:token', receiverController.getOnboarding);
router.put('/onboard/:token', receiverController.saveOnboarding);
router.post(
  '/onboard/:token/audio-verify',
  uploadAudio,
  handleMulterError,
  receiverController.verifyAudio,
);
router.post('/onboard/:token/submit', receiverController.submitOnboarding);
router.post('/onboard/:token/retry', receiverController.retryOnboarding);

module.exports = router;
