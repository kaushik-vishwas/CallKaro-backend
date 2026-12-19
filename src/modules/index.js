const express = require('express');
const authRoutes = require('./auth/auth.routes');
const unifiedAuthRoutes = require('./auth/unifiedAuth.routes');
const {rejectForeignRole} = require('../middleware/roleGuard');
const profileRoutes = require('./profile/profile.routes');
const walletRoutes = require('./wallet/wallet.routes');
const agentRoutes = require('./agent/agent.routes');
const receiverRoutes = require('./receiver/receiver.routes');
const callerSupportRoutes = require('./support/caller-support.routes');
const receiverSupportRoutes = require('./support/receiver-support.routes');

/**
 * Compatibility router — same paths the mobile app already uses (/api/caller/*).
 * Domains are split into modules; paths stay stable for Render ↔ local switching.
 */
function createCallerCompatibilityRouter() {
  const router = express.Router();

  router.use(authRoutes);
  router.use(profileRoutes);
  router.use(walletRoutes);
  // Explicit support mount (apps call /api/caller/support/*)
  router.use(callerSupportRoutes);
  // Daily connection push: device tokens, preferences, clicks, receiver card
  router.use(require('./push/push.routes'));
  // Caller app install tracking (public; POST /api/caller/app-install)
  router.use(require('./installs/installs.routes'));
  // Call / payment failure reports (POST /api/caller/failures)
  router.use(require('./failures/failures.routes'));
  // App foreground sessions for DAU/WAU/MAU (POST /api/caller/sessions)
  router.use(require('./sessions/sessions.routes'));

  return router;
}

// Paths that stay open to any token (or none). Everything else under a role's
// mount refuses a token from the other role with 403. See middleware/roleGuard.js.
const CALLER_PUBLIC_PATHS = [
  '/signup', '/verify-otp', '/resend-otp', '/forgot-password',
  '/create-new-password', '/login', '/quick-login', '/app-install',
];
const RECEIVER_PUBLIC_PATHS = ['/login', '/onboard/', '/registration/'];
const AUTH_LEGACY_PUBLIC_PATHS = [
  '/signup', '/verify-otp', '/resend-otp', '/forgot-password',
  '/create-new-password', '/login', '/quick-login',
];

function registerModuleRoutes(app) {
  // Existing mobile contract. Caller routes refuse receiver tokens.
  app.use('/api/caller', rejectForeignRole('caller', CALLER_PUBLIC_PATHS), createCallerCompatibilityRouter());

  // Agent panel
  app.use('/api/agent', agentRoutes);

  // Unified auth (both roles) mounts first so its paths take precedence.
  app.use('/api/auth', unifiedAuthRoutes);
  app.use('/api/auth', rejectForeignRole('caller', AUTH_LEGACY_PUBLIC_PATHS), authRoutes);
  app.use('/api/profile', profileRoutes);
  app.use('/api/wallet', walletRoutes);
  // Receiver routes refuse caller tokens. receiverAuthRequired also refuses them per route.
  app.use('/api/receiver', rejectForeignRole('receiver', RECEIVER_PUBLIC_PATHS), receiverRoutes);
  // Explicit support mount for receiver app (/api/receiver/support/*)
  app.use('/api/receiver', rejectForeignRole('receiver', RECEIVER_PUBLIC_PATHS), receiverSupportRoutes);
  app.use('/api/chat', require('./chat/chat.routes'));
  app.use('/api/calls', require('./calls/calls.routes'));
  app.use('/api/notifications', require('./notifications/notifications.routes'));
  app.use('/api/uploads', require('./uploads/uploads.routes'));
  app.use('/api/admin', require('./admin/admin.routes'));
}

module.exports = {registerModuleRoutes, createCallerCompatibilityRouter};
