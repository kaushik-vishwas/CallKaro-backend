const mongoose = require('mongoose');

/**
 * One row per call / payment failure, powering the admin dashboard
 * "Call Failure" and "Payment Failure" cards.
 *
 * Sources:
 *  - client (Caller app): network + API failures (the server can't see a
 *    request that never reached it), Stream join failures, Razorpay
 *    checkout failures. Queued offline and flushed later.
 *  - server: calls that dropped / never connected (stale), Razorpay
 *    signature mismatches.
 *
 * `dedupKey` is unique — it's what guarantees each failure counts once:
 *  - tied to a call/order → `${kind}:${category}:ref:${refId}` so the client
 *    report and the server hook for the same call/order collapse to one row
 *  - otherwise → `${kind}:${category}:evt:${eventId}` (client-generated id,
 *    so retried uploads of the same event never double count)
 */
const FAILURE_KINDS = ['call', 'payment'];
const FAILURE_CATEGORIES = {
  call: ['network', 'api', 'connection'],
  payment: ['network', 'api', 'gateway'],
};

const failureEventSchema = new mongoose.Schema(
  {
    dedupKey: {type: String, required: true, unique: true},
    kind: {type: String, enum: FAILURE_KINDS, required: true},
    category: {
      type: String,
      enum: ['network', 'api', 'connection', 'gateway'],
      required: true,
    },
    source: {type: String, enum: ['client', 'server'], required: true},
    app: {type: String, enum: ['caller', 'server'], required: true},
    userId: {type: String, default: null, index: true},
    refId: {type: String, default: null},
    // Where it failed: start_call, accept_call, join_media, create_order,
    // verify_payment, checkout, call_dropped, signature_mismatch …
    stage: {type: String, default: null},
    httpStatus: {type: Number, default: null},
    code: {type: String, default: null},
    message: {type: String, default: null},
    occurredAt: {type: Date, required: true},
  },
  {timestamps: true, collection: 'failure_events'},
);

failureEventSchema.index({kind: 1, occurredAt: -1, category: 1});

module.exports =
  mongoose.models.FailureEvent ||
  mongoose.model('FailureEvent', failureEventSchema);
module.exports.FAILURE_KINDS = FAILURE_KINDS;
module.exports.FAILURE_CATEGORIES = FAILURE_CATEGORIES;
