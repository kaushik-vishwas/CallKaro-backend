const mongoose = require('mongoose');
const crypto = require('crypto');

const CALL_STATUSES = [
  'ringing',
  'accepted',
  'connected',
  'ended',
  'rejected',
  'missed',
  'busy',
  'failed',
];

const END_REASONS = [
  'caller_hangup',
  'receiver_hangup',
  'rejected',
  'missed',
  'busy',
  'insufficient_coins',
  'timeout',
  'failed',
  'stale',
  'receiver_went_online',
  'receiver_went_offline',
  'time_limit',
];

const callSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `CALL-${crypto.randomUUID()}`,
    },
    callerId: {type: String, required: true, index: true},
    receiverId: {type: String, required: true, index: true},
    /**
     * [call-diag] Temporary: what the server sent for call:accepted / call:connected
     * (room, socket count, instance, time, and how many clients acked). Remove with diagnostics.
     */
    acceptDelivery: {type: mongoose.Schema.Types.Mixed, default: () => ({})},
    status: {
      type: String,
      enum: CALL_STATUSES,
      default: 'ringing',
      index: true,
    },
    /** Media provider: 'mock' (local) or 'agora'. 'getstream' kept only so older call rows still validate. */
    provider: {
      type: String,
      enum: ['mock', 'agora', 'getstream'],
      default: 'mock',
    },
    providerPayload: {type: mongoose.Schema.Types.Mixed, default: {}},
    coinRatePerMinute: {type: Number, required: true, min: 1},
    /** Coins the receiver keeps per minute after the admin split (set at call start). */
    receiverCoinsPerMinute: {type: Number, default: 0},
    startedAt: {type: Date, default: Date.now},
    ringingAt: {type: Date, default: Date.now},
    acceptedAt: {type: Date, default: null},
    connectedAt: {type: Date, default: null},
    endedAt: {type: Date, default: null},
    lastHeartbeatAt: {type: Date, default: null},
    durationSeconds: {type: Number, default: 0},
    billedMinutes: {type: Number, default: 0},
    coinsCharged: {type: Number, default: 0},
    welcomeMinutesUsed: {type: Number, default: 0},
    rewardCoinsUsed: {type: Number, default: 0},
    promoCoinsUsed: {type: Number, default: 0},
    walletCoinsUsed: {type: Number, default: 0},
    giftsCoinsCharged: {type: Number, default: 0},
    /** Coins from gifts that the receiver earned (their share of giftsCoinsCharged). */
    receiverGiftCoinsCredited: {type: Number, default: 0},
    /** Internal coin units credited to receiver (800/min share). */
    receiverCoinsCredited: {type: Number, default: 0},
    /** INR credited to receiver wallet from this call. */
    receiverEarningsInr: {type: Number, default: 0},
    /** Server call clock: time with media down is excluded from billing. */
    pausedMs: {type: Number, default: 0},
    pauseStartedAt: {type: Date, default: null},
    pauseDetectedAt: {type: Date, default: null},
    callerSeenAt: {type: Date, default: null},
    receiverSeenAt: {type: Date, default: null},
    callerMediaOk: {type: Boolean, default: true},
    receiverMediaOk: {type: Boolean, default: true},
    /** Short lock so only one billing settlement runs for a call at a time. */
    billingLockUntil: {type: Date, default: null},
    gifts: {
      type: [
        {
          id: {type: String, required: true},
          giftId: {type: String, required: true},
          name: {type: String, required: true},
          emoji: {type: String, default: '🎁'},
          category: {type: String, default: 'Basic'},
          coins: {type: Number, required: true, min: 1},
          /** Total coins for this line (unitCoins x quantity). */
          quantity: {type: Number, default: 1, min: 1},
          unitCoins: {type: Number, default: 0},
          transactionId: {type: String, default: null},
          sentAt: {type: Date, default: Date.now},
        },
      ],
      default: [],
    },
    endReason: {
      type: String,
      enum: END_REASONS,
      default: null,
    },
    callerSnapshot: {
      name: {type: String, default: 'Caller'},
      avatarUrl: {type: String, default: ''},
    },
    receiverSnapshot: {
      name: {type: String, default: 'Receiver'},
      avatarUrl: {type: String, default: ''},
      age: {type: Number, default: null},
    },
    identityFeedback: {
      matched: {type: Boolean, default: null},
      reasons: {type: [String], default: []},
      otherText: {type: String, default: ''},
      skipped: {type: Boolean, default: false},
      submittedAt: {type: Date, default: null},
    },
  },
  {timestamps: true, collection: 'calls'},
);

callSchema.index({callerId: 1, createdAt: -1});
callSchema.index({receiverId: 1, createdAt: -1});
callSchema.index({status: 1, startedAt: -1});

module.exports = mongoose.model('Call', callSchema);
module.exports.CALL_STATUSES = CALL_STATUSES;
module.exports.END_REASONS = END_REASONS;
