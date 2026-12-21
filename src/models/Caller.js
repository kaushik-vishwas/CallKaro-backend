const mongoose = require('mongoose');

/**
 * Caller = end-user of the mobile caller app (formerly User).
 * Collection: callers
 *
 * Wallet coins (`coins`) are paid/recharged balance.
 * Welcome talk minutes and daily check-in reward coins are SEPARATE rewards.
 */
const callerSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    name: {type: String, required: true, trim: true},
    phone: {type: String, default: ''},
    /** Set at unified registration (Male). Null for accounts created before unified auth. */
    gender: {type: String, enum: ['male', 'female', null], default: null},
    phoneVerifiedAt: {type: Date, default: null},
    profile: {type: String, default: ''},
    avatarUrl: {type: String, default: ''},
    passwordHash: {type: String, required: true},
    /** Paid / recharged wallet coins — not used for welcome/check-in rewards. */
    coins: {type: Number, default: 0},
    isVerified: {type: Boolean, default: false},

    /** Welcome reward: free talk minutes (separate from wallet). */
    welcomeTalkMinutes: {type: Number, default: 0},
    welcomeTalkClaimed: {type: Boolean, default: false},

    /**
     * Daily check-in reward coins (separate from wallet).
     * Fresh 1600 each claim day; previous day's unused balance expires next day.
     */
    rewardCoins: {type: Number, default: 0},
    /** Promotional coins from recharge reward campaigns. Spent before purchased coins. */
    promoCoins: {type: Number, default: 0},
    rewardCoinsDate: {type: String, default: null},
    dailyCheckInClaimedDates: {type: [String], default: []},

    /**
     * Lifetime connected talk time (seconds) across all calls.
     * Used for 30 / 60 / 120 minute milestone rewards.
     */
    lifetimeTalkSeconds: {type: Number, default: 0},
    /** Claimed milestone minute thresholds, e.g. [30, 60]. */
    claimedTalkMilestones: {type: [Number], default: []},
    /** Milestones already notified as unlocked. */
    notifiedTalkMilestones: {type: [Number], default: []},

    /** VIP membership — active while vipExpiresAt is in the future. */
    vipPlan: {type: String, default: null},
    vipExpiresAt: {type: Date, default: null},
    /** Which expiry we already sent the "ending soon" / "expired" notice for. */
    vipExpiringNoticeFor: {type: Date, default: null},
    vipExpiredNoticeFor: {type: Date, default: null},

    /**
     * Lifetime coins credited via wallet recharge (not welcome/check-in/VIP bonus).
     * Caller level from the ladder in services/callerLevels.js (max 15).
     */
    lifetimeRechargedCoins: {type: Number, default: 0},
    /** Caller opt-out for the daily connection push notifications. */
    pushNotificationsEnabled: {type: Boolean, default: true},
    /**
     * Per-category push switches for event notifications. A missing key counts as ON.
     * Inbox history is kept regardless; these only control device pushes.
     */
    notificationPreferences: {
      followedOnline: {type: Boolean, default: true},
      chatMessages: {type: Boolean, default: true},
      missedCalls: {type: Boolean, default: true},
      walletRecharge: {type: Boolean, default: true},
      vipSubscription: {type: Boolean, default: true},
      promotions: {type: Boolean, default: true},
      levelUpdates: {type: Boolean, default: true},
    },

    /** Admin moderation — blocked callers cannot login or chat. */
    isBlocked: {type: Boolean, default: false, index: true},
    /** Soft moderation — suspended callers cannot login until reactivated. */
    isSuspended: {type: Boolean, default: false, index: true},
    /** Admin delete: the record is kept (never hard-deleted) and shown as Deleted. Login and API access stop. */
    deletedAt: {type: Date, default: null, index: true},
    /** Current login session. A new login here signs the older one out. */
    activeSessionId: {type: String, default: null},
    moderationReason: {type: String, default: ''},

    /** Last chat/socket presence ping — used for Online indicators. */
    chatLastSeenAt: {type: Date, default: null, index: true},
  },
  {timestamps: true, collection: 'callers'},
);

module.exports = mongoose.model('Caller', callerSchema);
