const mongoose = require('mongoose');
const crypto = require('crypto');

const AGENT_NOTIFICATION_TYPES = ['compliance_assigned'];

/** Bell-icon notices for an agent (e.g. a compliance case assigned by admin). */
const agentNotificationSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `AGN-${crypto.randomUUID()}`,
    },
    agentId: {type: String, required: true, index: true},
    type: {
      type: String,
      enum: AGENT_NOTIFICATION_TYPES,
      required: true,
      index: true,
    },
    title: {type: String, required: true, trim: true},
    body: {type: String, required: true, trim: true},
    data: {type: mongoose.Schema.Types.Mixed, default: {}},
    readAt: {type: Date, default: null},
  },
  {timestamps: true, collection: 'agent_notifications'},
);

agentNotificationSchema.index({agentId: 1, createdAt: -1});
agentNotificationSchema.index({agentId: 1, readAt: 1});

module.exports = mongoose.model('AgentNotification', agentNotificationSchema);
module.exports.AGENT_NOTIFICATION_TYPES = AGENT_NOTIFICATION_TYPES;
