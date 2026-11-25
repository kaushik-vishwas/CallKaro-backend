const express = require('express');
const {ok, fail} = require('../../utils/response');
const {authRequired} = require('../../middleware/auth');
const failureEventService = require('../../services/failureEvent.service');

const router = express.Router();
const MAX_BATCH = 50;

/**
 * POST /api/caller/failures — Caller app uploads queued call / payment
 * failures: {events: [{eventId, kind, category, refId?, stage?, ...}]}.
 * Idempotent: re-sending the same events never double counts.
 */
router.post('/failures', authRequired, async (req, res) => {
  try {
    const events = Array.isArray(req.body?.events) ? req.body.events : null;
    if (!events) return fail(res, 'events array required.', 400);
    if (events.length > MAX_BATCH) {
      return fail(res, `At most ${MAX_BATCH} events per request.`, 400);
    }
    const result = await failureEventService.recordClientEvents(
      events,
      req.auth?.userId,
    );
    return ok(res, result, 'Failures recorded');
  } catch (err) {
    console.error('[failures.report]', err);
    return fail(res, 'Failed to record failures.', 500);
  }
});

module.exports = router;
