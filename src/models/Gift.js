const mongoose = require('mongoose');

const GIFT_CATEGORIES = ['Basic', 'Romantic', 'Premium', 'Luxury'];

const giftSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    name: {type: String, required: true, trim: true, maxlength: 60},
    emoji: {type: String, default: '🎁'},
    category: {
      type: String,
      enum: GIFT_CATEGORIES,
      default: 'Basic',
      index: true,
    },
    /** Price per single gift, in coins. */
    coins: {type: Number, required: true, min: 1},
    /** S3 object key for the image or animation (resolved to a URL on read). */
    mediaKey: {type: String, default: ''},
    mediaType: {type: String, enum: ['image', 'animation', ''], default: ''},
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      index: true,
    },
    sortOrder: {type: Number, default: 0},
  },
  {timestamps: true},
);

module.exports = mongoose.model('Gift', giftSchema);
module.exports.GIFT_CATEGORIES = GIFT_CATEGORIES;
