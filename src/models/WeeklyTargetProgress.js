const mongoose = require('mongoose');

/**
 * One row per (target, receiver): live progress and reward state.
 * rewardStatus: none (not eligible) → pending (eligible, awaiting window end)
 *               → processing (being credited) → credited (final, once).
 * The unique index on (targetId, receiverId) prevents duplicate rows, and
 * crediting only moves pending → processing → credited, so a reward is
 * credited at most once.
 */
const weeklyTargetProgressSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    targetId: {type: String, required: true, index: true},
    receiverId: {type: String, required: true, index: true},
    achievedCoins: {type: Number, default: 0, min: 0},
    giftValueInr: {type: Number, default: 0, min: 0},
    rewardInr: {type: Number, default: 0, min: 0},
    eligible: {type: Boolean, default: false, index: true},
    rewardStatus: {
      type: String,
      enum: ['none', 'pending', 'processing', 'credited'],
      default: 'none',
      index: true,
    },
    rewardCreditedAt: {type: Date, default: null},
    lastSyncedAt: {type: Date, default: null},
  },
  {timestamps: true},
);

weeklyTargetProgressSchema.index({targetId: 1, receiverId: 1}, {unique: true});

module.exports = mongoose.model('WeeklyTargetProgress', weeklyTargetProgressSchema);
