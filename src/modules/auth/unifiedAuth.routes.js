const express = require('express');
const unified = require('./unifiedAuth.controller');

/**
 * Mounted at /api/auth BEFORE the legacy caller auth routes, so these paths take
 * precedence. Legacy /api/caller/* paths are not affected.
 */
const router = express.Router();

router.post('/login', unified.login);
router.post('/phone/lookup', unified.phoneLookup);
router.post('/login-otp/start', unified.phoneLoginStart);
router.post('/login-otp/verify', unified.phoneLoginVerify);
router.post('/register/start', unified.registerStart);
router.post('/register/verify', unified.registerVerify);
router.post('/register/resend', unified.registerResend);
router.post('/phone/start', unified.unifiedAuthRequired, unified.phoneStart);
router.post('/phone/verify', unified.unifiedAuthRequired, unified.phoneVerify);

module.exports = router;
