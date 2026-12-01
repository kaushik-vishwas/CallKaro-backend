const mongoose = require('mongoose');

/**
 * One row per offer a caller has been given. A caller's sequence of offers
 * for a day shares a `cycleId`. Status moves:
 *   waiting   → active (at unlockAt) → completed (verified payment)
 *                                    → expired   (validity passed)
 */
const rechargeOfferAttemptSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    callerId: {type: String, required: true, index: true},
    cycleId: {type: String, required: true},
    /** IST date (YYYY-MM-DD) the cycle started on. */
    dayKey: {type: String, required: true, index: true},
    offerId: {type: String, default: null},
    position: {type: Number, required: true, min: 1},
    amountInr: {type: Number, required: true},
    coins: {type: Number, required: true},
    status: {
      type: String,
      enum: ['waiting', 'active', 'completed', 'expired'],
      required: true,
      index: true,
    },
    unlockAt: {type: Date, default: null},
    activatedAt: {type: Date, default: null},
    expiresAt: {type: Date, default: null},
    completedAt: {type: Date, default: null},
    expiredAt: {type: Date, default: null},
    orderId: {type: String, default: null},
    paymentId: {type: String, default: null},
    coinsGranted: {type: Number, default: 0},
  },
  {timestamps: true},
);

rechargeOfferAttemptSchema.index({callerId: 1, cycleId: 1, position: 1}, {unique: true});

module.exports = mongoose.model('RechargeOfferAttempt', rechargeOfferAttemptSchema);
