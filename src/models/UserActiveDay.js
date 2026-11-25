const mongoose = require('mongoose');

/**
 * Per-user, per-IST-day total of qualifying session time (sessions ≥ 30s
 * only). A day is "active" when seconds ≥ 60. Sessions crossing midnight
 * are split across the days they cover.
 */
const userActiveDaySchema = new mongoose.Schema(
  {
    userId: {type: String, required: true},
    /** IST calendar date, YYYY-MM-DD. */
    day: {type: String, required: true},
    seconds: {type: Number, default: 0},
  },
  {timestamps: true, collection: 'user_active_days'},
);

userActiveDaySchema.index({userId: 1, day: 1}, {unique: true});
userActiveDaySchema.index({day: 1, seconds: 1});

module.exports =
  mongoose.models.UserActiveDay ||
  mongoose.model('UserActiveDay', userActiveDaySchema);
