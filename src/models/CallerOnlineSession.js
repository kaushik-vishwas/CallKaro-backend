const mongoose = require('mongoose');

/**
 * One row per caller "app online" stretch (socket connected). `endedAt` is
 * null while the caller is still connected. Mirrors ReceiverOnlineSession so
 * the admin dashboard can compute caller idle time = online time − call time
 * for any date range.
 */
const callerOnlineSessionSchema = new mongoose.Schema(
  {
    callerId: {type: String, required: true},
    startedAt: {type: Date, required: true},
    endedAt: {type: Date, default: null},
  },
  {timestamps: true, collection: 'caller_online_sessions'},
);

callerOnlineSessionSchema.index({callerId: 1, endedAt: 1});
callerOnlineSessionSchema.index({startedAt: 1, endedAt: 1});

module.exports =
  mongoose.models.CallerOnlineSession ||
  mongoose.model('CallerOnlineSession', callerOnlineSessionSchema);
