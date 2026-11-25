const mongoose = require('mongoose');

/** Editable VIP subscription plan (weekly / monthly). */
const vipPlanSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, enum: ['weekly', 'monthly']},
    label: {type: String, default: ''},
    title: {type: String, required: true},
    priceInr: {type: Number, required: true, min: 1},
    originalInr: {type: Number, required: true, min: 1},
    days: {type: Number, required: true, min: 1},
    bonusCoins: {type: Number, default: 0, min: 0},
    coinDiscountPercent: {type: Number, default: 0, min: 0, max: 90},
    /** Bonus coins credited on every recharge while subscribed (% of recharged coins). */
    rechargeBonusPercent: {type: Number, default: 0, min: 0, max: 50},
    /** Subscriber benefits — only checked ones are granted to callers on this plan. */
    benefits: {
      videoDiscount: {type: Boolean, default: true},
      rechargeBonus: {type: Boolean, default: true},
      freeChat: {type: Boolean, default: true},
      crownProfile: {type: Boolean, default: true},
      prioritySupport: {type: Boolean, default: true},
    },
    perDayLabel: {type: String, default: ''},
    saveBadge: {type: String, default: null},
    status: {type: String, enum: ['active', 'inactive'], default: 'active'},
  },
  {timestamps: true},
);

module.exports = mongoose.model('VipPlan', vipPlanSchema);
