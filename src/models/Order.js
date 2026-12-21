const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    userId: {type: String, required: true, index: true},
    purpose: {
      type: String,
      enum: ['recharge', 'vip', 'recharge_offer'],
      default: 'recharge',
      index: true,
    },
    planId: {type: String, default: null},
    /** Set for purpose 'recharge_offer': the RechargeOfferAttempt this order pays for. */
    offerAttemptId: {type: String, default: null, index: true},
    amount: {type: Number, required: true},
    amountPaise: {type: Number, required: true},
    coins: {type: Number, default: 0},
    /** Subscriber recharge bonus credited on top of `coins` (recharge orders only). */
    bonusCoins: {type: Number, default: 0},
    currency: {type: String, default: 'INR'},
    status: {
      type: String,
      enum: ['created', 'paid', 'failed'],
      default: 'created',
    },
    razorpayPaymentId: {type: String, default: null},
    razorpaySignature: {type: String, default: null},
    paidAt: {type: Date, default: null},
    /** Set once the recharge coins are credited (guards against double credit). */
    fulfilledAt: {type: Date, default: null},
  },
  {timestamps: true},
);

module.exports = mongoose.model('Order', orderSchema);
