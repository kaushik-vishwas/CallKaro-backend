const mongoose = require('mongoose');

/** One step in the admin-configured offer sequence (position 1 is the first offer). */
const rechargeOfferSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    position: {type: Number, required: true, min: 1, index: true},
    amountInr: {type: Number, required: true, min: 1},
    coins: {type: Number, required: true, min: 1},
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      index: true,
    },
  },
  {timestamps: true},
);

module.exports = mongoose.model('RechargeOffer', rechargeOfferSchema);
