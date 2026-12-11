const mongoose = require('mongoose');

/**
 * Company-assigned weekly coin target (no agent involvement).
 * A receiver who gifts-in at least `targetCoins` during [startDate, endDate]
 * is eligible for `rewardPercent` of that window's gift value.
 * Dates are IST calendar days (YYYY-MM-DD), both inclusive.
 */
const weeklyTargetSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    name: {type: String, required: true, trim: true, maxlength: 80},
    targetCoins: {type: Number, required: true, min: 1},
    rewardPercent: {type: Number, required: true, default: 35, min: 0, max: 100},
    startDate: {type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/},
    endDate: {type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/},
    /** true = every active receiver; false = only `receiverIds`. */
    assignAll: {type: Boolean, default: false},
    receiverIds: {type: [String], default: []},
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      index: true,
    },
    /** Set once the window has ended and rewards were settled. Cleared on edit. */
    settledAt: {type: Date, default: null},
  },
  {timestamps: true},
);

module.exports = mongoose.model('WeeklyTarget', weeklyTargetSchema);
