const mongoose = require('mongoose');

/**
 * Recharge reward campaign (admin-configured).
 * A caller whose successful recharge is >= minRechargeInr enrolls and can claim
 * the daily promotional coins in dailyCoins (index 0 = Day 1).
 */
const rewardCampaignSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    name: {type: String, required: true, trim: true, maxlength: 80},
    minRechargeInr: {type: Number, required: true, min: 1},
    durationDays: {type: Number, required: true, min: 1, max: 31},
    /** One entry per day of the base schedule; length === durationDays. */
    dailyCoins: {type: [Number], required: true, default: []},
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      index: true,
    },
    /** Validity window (optional). Null = open-ended. */
    startsAt: {type: Date, default: null},
    endsAt: {type: Date, default: null},
    /**
     * forfeit: a day not claimed on its own day is lost (default).
     * pause:   days are claimed in order; the campaign waits for the caller.
     */
    missedDayPolicy: {
      type: String,
      enum: ['forfeit', 'pause'],
      default: 'forfeit',
    },
    /**
     * Rule when the caller recharges again while the campaign is running:
     * extend: add another full cycle of days (default), restart: start over, none: ignore.
     */
    extensionPolicy: {
      type: String,
      enum: ['extend', 'restart', 'none'],
      default: 'extend',
    },
  },
  {timestamps: true},
);

module.exports = mongoose.model('RewardCampaign', rewardCampaignSchema);
