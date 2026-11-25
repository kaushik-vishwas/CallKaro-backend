const mongoose = require('mongoose');

const rechargePackSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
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

module.exports = mongoose.model('RechargePack', rechargePackSchema);
