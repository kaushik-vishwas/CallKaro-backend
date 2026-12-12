const mongoose = require('mongoose');
const crypto = require('crypto');

const ADMIN_NOTIFICATION_TYPES = ['receiver_agent_approved'];

/**
 * Bell-icon notices for admins. `readBy` holds the admin ids that have read
 * the notice, so each admin's unread count is tracked separately.
 */
const adminNotificationSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `ADN-${crypto.randomUUID()}`,
    },
    type: {
      type: String,
      enum: ADMIN_NOTIFICATION_TYPES,
      required: true,
      index: true,
    },
    title: {type: String, required: true, trim: true},
    body: {type: String, required: true, trim: true},
    receiverId: {type: String, default: null, index: true},
    agentId: {type: String, default: null},
    data: {type: mongoose.Schema.Types.Mixed, default: {}},
    readBy: {type: [String], default: []},
  },
  {timestamps: true, collection: 'admin_notifications'},
);

adminNotificationSchema.index({createdAt: -1});
adminNotificationSchema.index({readBy: 1, createdAt: -1});

module.exports = mongoose.model('AdminNotification', adminNotificationSchema);
module.exports.ADMIN_NOTIFICATION_TYPES = ADMIN_NOTIFICATION_TYPES;
