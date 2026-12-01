const mongoose = require('mongoose');

const templateSchema = new mongoose.Schema(
  {
    id: {type: String, required: true},
    title: {type: String, required: true, trim: true, maxlength: 60},
    body: {type: String, required: true, trim: true, maxlength: 200},
  },
  {_id: false},
);

/** Singleton (key: 'default') for the daily connection push campaign. */
const pushSettingsSchema = new mongoose.Schema(
  {
    key: {type: String, default: 'default', unique: true},
    enabled: {type: Boolean, default: false},
    dailyCount: {type: Number, default: 5, min: 1, max: 10},
    /** Delivery window in IST hours. Slots are spread across [start, end). */
    windowStartHour: {type: Number, default: 10, min: 0, max: 23},
    windowEndHour: {type: Number, default: 22, min: 1, max: 24},
    /**
     * Ordering within each availability tier:
     *  - random: uniform random
     *  - ranked: leaderboard score, random tie-break
     */
    selectionMode: {type: String, enum: ['random', 'ranked'], default: 'random'},
    /** Available (online, not busy) receivers are offered before offline ones. */
    prioritizeOnline: {type: Boolean, default: true},
    /** Only receivers with a caller-facing profile photo are eligible. */
    requirePhoto: {type: Boolean, default: true},
    /** Hours after a notification within which a profile visit, chat or call is credited to it. */
    attributionWindowHours: {type: Number, default: 6, min: 1, max: 48},
    templates: {type: [templateSchema], default: []},
  },
  {timestamps: true},
);

module.exports = mongoose.model('PushSettings', pushSettingsSchema);
