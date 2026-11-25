const express = require('express');
const {ok, fail} = require('../../utils/response');
const appInstallService = require('../../services/appInstall.service');

const router = express.Router();

// Light per-IP throttle: the endpoint is public (installs report before
// login), so cap how fast one client can submit device keys.
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 20;
const hits = new Map();

function throttle(req, res, next) {
  const ip =
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.ip ||
    'unknown';
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    hits.set(ip, {start: now, count: 1});
  } else if (++entry.count > MAX_PER_WINDOW) {
    return fail(res, 'Too many requests.', 429);
  }
  if (hits.size > 50_000) {
    for (const [key, value] of hits) {
      if (now - value.start > WINDOW_MS) hits.delete(key);
    }
  }
  return next();
}

/**
 * POST /api/caller/app-install — Caller app reports its install once.
 * Idempotent per device; see services/appInstall.service.js.
 */
router.post('/app-install', throttle, async (req, res) => {
  try {
    const {error, doc} = appInstallService.parseReport(req.body);
    if (error) return fail(res, error, 400);
    const result = await appInstallService.recordInstall(doc);
    return ok(res, result, 'Install recorded');
  } catch (err) {
    console.error('[installs.report]', err);
    return fail(res, 'Failed to record install.', 500);
  }
});

module.exports = router;
