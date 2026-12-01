const mongoose = require('mongoose');

/** Singleton (key: 'default') — admin-controlled timing and switches for progressive offers. */
const rechargeOfferSettingsSchema = new mongoose.Schema(
  {
    key: {type: String, default: 'default', unique: true},
    enabled: {type: Boolean, default: true},
    /** Minutes between a successful payment and the next offer unlocking. */
    waitMinutes: {type: Number, default: 30, min: 0, max: 1440},
    /** Minutes an unlocked offer stays redeemable (countdown length). */
    validityMinutes: {type: Number, default: 120, min: 1, max: 1440},
    /** When true, a caller's offer sequence starts at most once per IST day. */
    firstOfferOncePerDay: {type: Boolean, default: true},
  },
  {timestamps: true},
);

module.exports = mongoose.model('RechargeOfferSettings', rechargeOfferSettingsSchema);
