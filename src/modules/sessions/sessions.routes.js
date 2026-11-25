const express = require('express');
const {ok, fail} = require('../../utils/response');
const {authRequired} = require('../../middleware/auth');
const activeUsersService = require('../../services/activeUsers.service');

const router = express.Router();
const MAX_BATCH = 50;

/**
 * POST /api/caller/sessions — Caller app uploads completed foreground
 * sessions: {sessions: [{sessionId, startedAt, endedAt}]}. Idempotent.
 */
router.post('/sessions', authRequired, async (req, res) => {
  try {
    const sessions = Array.isArray(req.body?.sessions) ? req.body.sessions : null;
    if (!sessions) return fail(res, 'sessions array required.', 400);
    if (sessions.length > MAX_BATCH) {
      return fail(res, `At most ${MAX_BATCH} sessions per request.`, 400);
    }
    if (req.auth?.role && req.auth.role !== 'caller') {
      return fail(res, 'Only caller sessions are tracked.', 403);
    }
    const result = await activeUsersService.recordSessions(
      req.auth.userId,
      sessions,
    );
    return ok(res, result, 'Sessions recorded');
  } catch (err) {
    console.error('[sessions.report]', err);
    return fail(res, 'Failed to record sessions.', 500);
  }
});

module.exports = router;
