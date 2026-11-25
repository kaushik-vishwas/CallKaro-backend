const mongoose = require('mongoose');

/** Per-minute caller charge (coins) for one receiver category/level. */
const callRateSchema = new mongoose.Schema(
  {
    level: {type: Number, required: true, unique: true, enum: [1, 2, 3]},
    coinsPerMinute: {type: Number, required: true, min: 1},
  },
  {timestamps: true},
);

module.exports = mongoose.model('CallRate', callRateSchema);
