const mongoose = require('mongoose');

/**
 * Singleton (id: 'global') holding the gift revenue split in percent.
 * Must always sum to 100. Editable from the admin panel.
 */
const giftSettingsSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, default: 'global'},
    adminPercent: {type: Number, default: 80, min: 0, max: 100},
    receiverPercent: {type: Number, default: 15, min: 0, max: 100},
    agentPercent: {type: Number, default: 5, min: 0, max: 100},
  },
  {timestamps: true},
);

module.exports = mongoose.model('GiftSettings', giftSettingsSchema);
