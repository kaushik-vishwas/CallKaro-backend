const mongoose = require('mongoose');

/** One row per gift send (a send may carry a quantity > 1). Immutable ledger entry. */
const giftTransactionSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    /** Client-supplied key; a repeated key for the same caller returns the original send. */
    idempotencyKey: {type: String, default: null},
    callId: {type: String, required: true, index: true},
    callerId: {type: String, required: true, index: true},
    receiverId: {type: String, required: true, index: true},
    agentId: {type: String, default: null, index: true},
    giftId: {type: String, required: true, index: true},
    giftName: {type: String, required: true},
    giftEmoji: {type: String, default: '🎁'},
    giftCategory: {type: String, default: 'Basic'},
    unitCoins: {type: Number, required: true},
    quantity: {type: Number, required: true, min: 1},
    totalCoins: {type: Number, required: true, min: 1},
    /** Coin split of totalCoins; the three always sum to totalCoins. */
    adminCoins: {type: Number, required: true, default: 0},
    receiverCoins: {type: Number, required: true, default: 0},
    agentCoins: {type: Number, required: true, default: 0},
    /** INR equivalents credited to each party. */
    adminInr: {type: Number, default: 0},
    receiverInr: {type: Number, default: 0},
    agentInr: {type: Number, default: 0},
    /** Percentages in effect at send time (snapshot). */
    split: {
      admin: {type: Number, default: 0},
      receiver: {type: Number, default: 0},
      agent: {type: Number, default: 0},
    },
    /** Coins paid from the caller's reward vs wallet balance. */
    promoCoinsUsed: {type: Number, default: 0},
    rewardCoinsUsed: {type: Number, default: 0},
    walletCoinsUsed: {type: Number, default: 0},
    /** 'credited' once shares are posted to earnings; 'failed' if posting errored. */
    creditStatus: {
      type: String,
      enum: ['pending', 'credited', 'failed'],
      default: 'pending',
      index: true,
    },
  },
  {timestamps: true},
);

giftTransactionSchema.index(
  {callerId: 1, idempotencyKey: 1},
  {unique: true, partialFilterExpression: {idempotencyKey: {$type: 'string'}}},
);

module.exports = mongoose.model('GiftTransaction', giftTransactionSchema);
