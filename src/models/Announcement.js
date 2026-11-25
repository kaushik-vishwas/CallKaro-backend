const mongoose = require('mongoose');
const crypto = require('crypto');

/** An admin broadcast (announcement or offer) sent to all active callers. */
const announcementSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `ANN-${crypto.randomUUID()}`,
    },
    kind: {type: String, enum: ['announcement', 'offer'], required: true},
    title: {type: String, required: true, trim: true, maxlength: 80},
    body: {type: String, required: true, trim: true, maxlength: 500},
    recipients: {type: Number, default: 0},
    createdBy: {type: String, default: ''},
  },
  {timestamps: true},
);

module.exports = mongoose.model('Announcement', announcementSchema);
