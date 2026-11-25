const mongoose = require('mongoose');

/**
 * One row per Caller app foreground session (app opened → backgrounded).
 * Unique (userId, sessionId) so a re-uploaded session is never counted
 * twice. Sessions under 30s are stored but never credited to an active day.
 */
const appSessionSchema = new mongoose.Schema(
  {
    userId: {type: String, required: true},
    sessionId: {type: String, required: true},
    startedAt: {type: Date, required: true},
    endedAt: {type: Date, required: true},
    durationSec: {type: Number, required: true},
    /** true when it met the 30s minimum and was added to UserActiveDay. */
    qualified: {type: Boolean, required: true},
  },
  {timestamps: true, collection: 'app_sessions'},
);

appSessionSchema.index({userId: 1, sessionId: 1}, {unique: true});
appSessionSchema.index({startedAt: -1});

module.exports =
  mongoose.models.AppSession || mongoose.model('AppSession', appSessionSchema);
