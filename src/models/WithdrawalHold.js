const mongoose = require('mongoose');
const crypto = require('crypto');

/**
 * A slice of a receiver's wallet that cannot be withdrawn until unlockAt.
 * Created when the receiver first becomes eligible (the locked share of the
 * eligible amount); released automatically once unlockAt has passed.
 */
const withdrawalHoldSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `HLD-${crypto.randomUUID()}`,
    },
    receiverId: {type: String, required: true, index: true},
    reason: {type: String, enum: ['first_eligibility'], required: true},
    amountInr: {type: Number, required: true, min: 0},
    eligibleAmountInr: {type: Number, default: 0},
    status: {type: String, enum: ['locked', 'released'], default: 'locked', index: true},
    unlockAt: {type: Date, required: true, index: true},
    releasedAt: {type: Date, default: null},
  },
  {timestamps: true, collection: 'withdrawal_holds'},
);

withdrawalHoldSchema.index({receiverId: 1, status: 1});

module.exports = mongoose.model('WithdrawalHold', withdrawalHoldSchema);
