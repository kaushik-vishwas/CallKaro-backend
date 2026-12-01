const mongoose = require('mongoose');

/**
 * One scheduled daily notification for a caller (slot 1..N of an IST day).
 * Holds the delivery state, the receiver it features, and the engagement
 * that followed (profile visit, chat or call).
 */
const pushDeliverySchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    callerId: {type: String, required: true, index: true},
    dayKey: {type: String, required: true, index: true},
    slot: {type: Number, required: true, min: 1},
    receiverId: {type: String, required: true},
    templateId: {type: String, default: ''},
    title: {type: String, required: true},
    body: {type: String, required: true},
    scheduledAt: {type: Date, required: true},
    status: {
      type: String,
      enum: ['scheduled', 'sending', 'sent', 'failed', 'skipped'],
      default: 'scheduled',
      index: true,
    },
    skipReason: {type: String, default: ''},
    sentAt: {type: Date, default: null},
    /** Expo tickets, one per device the message was sent to. */
    tickets: {
      type: [{ticketId: String, token: String, _id: false}],
      default: [],
    },
    /** Receipt outcome from Expo: pending → ok | error. */
    receiptStatus: {type: String, enum: ['pending', 'ok', 'error'], default: 'pending'},
    receiptError: {type: String, default: ''},
    deliveredAt: {type: Date, default: null},
    clickedAt: {type: Date, default: null},
    profileVisitedAt: {type: Date, default: null},
    interactionType: {type: String, enum: ['chat', 'call', null], default: null},
    interactedAt: {type: Date, default: null},
    /** Set once the attribution window has closed; no further updates. */
    finalized: {type: Boolean, default: false, index: true},
  },
  {timestamps: true},
);

pushDeliverySchema.index({callerId: 1, dayKey: 1, slot: 1}, {unique: true});
pushDeliverySchema.index({callerId: 1, receiverId: 1, sentAt: -1});
pushDeliverySchema.index({'tickets.ticketId': 1});

module.exports = mongoose.model('PushDelivery', pushDeliverySchema);
