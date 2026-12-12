const mongoose = require('mongoose');
const crypto = require('crypto');

/**
 * Device pushes for account and activity events, to callers and receivers.
 * Every row is one push to one recipient (`audience` says whose device).
 *
 * - dedupeKey: unique when set, so one event never queues twice.
 * - groupKey: at most one *pending* row per group (chat messages and earnings collapse into one push).
 * - scheduledAt: quiet hours, the 2-minute online check, the missed-request timer and grouping delays move this.
 *
 * Caller and receiver categories are validated in pushNotification.service.js.
 */
const callerPushQueueSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true, default: () => crypto.randomUUID()},
    audience: {type: String, enum: ['caller', 'receiver'], default: 'caller', index: true},
    callerId: {type: String, default: '', index: true},
    receiverId: {type: String, default: '', index: true},
    type: {type: String, required: true},
    category: {type: String, required: true},
    /** Urgent (transactions, account and moderation) ignores quiet hours. */
    urgent: {type: Boolean, default: false},
    title: {type: String, required: true},
    body: {type: String, default: ''},
    data: {type: mongoose.Schema.Types.Mixed, default: {}},
    /** Inbox notification this push belongs to, when one exists. */
    notificationId: {type: String, default: null},
    dedupeKey: {type: String, default: undefined},
    groupKey: {type: String, default: undefined},
    count: {type: Number, default: 1},
    status: {
      type: String,
      enum: ['pending', 'sending', 'sent', 'failed', 'skipped'],
      default: 'pending',
      index: true,
    },
    scheduledAt: {type: Date, required: true},
    attempts: {type: Number, default: 0},
    skipReason: {type: String, default: ''},
    sentAt: {type: Date, default: null},
    tickets: {
      type: [{ticketId: String, token: String, _id: false}],
      default: [],
    },
  },
  {timestamps: true, collection: 'caller_push_queue'},
);

callerPushQueueSchema.index(
  {dedupeKey: 1},
  {unique: true, partialFilterExpression: {dedupeKey: {$type: 'string'}}},
);
callerPushQueueSchema.index(
  {groupKey: 1, status: 1},
  {unique: true, partialFilterExpression: {groupKey: {$type: 'string'}, status: 'pending'}},
);
callerPushQueueSchema.index({status: 1, scheduledAt: 1});
callerPushQueueSchema.index({callerId: 1, category: 1, sentAt: -1});
callerPushQueueSchema.index({receiverId: 1, category: 1, sentAt: -1});

module.exports = mongoose.model('CallerPushQueue', callerPushQueueSchema);
