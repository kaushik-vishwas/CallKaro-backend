const mongoose = require('mongoose');

/**
 * One row per receiver "Online" stretch. `endedAt` is null while the
 * receiver is still online. Lets the admin dashboard compute online time
 * (and so idle time = online − call time) for any date range — the
 * lifetime `Receiver.onlineMinutes` counter can't answer "last 7 days".
 */
const receiverOnlineSessionSchema = new mongoose.Schema(
  {
    receiverId: {type: String, required: true},
    startedAt: {type: Date, required: true},
    endedAt: {type: Date, default: null},
  },
  {timestamps: true, collection: 'receiver_online_sessions'},
);

receiverOnlineSessionSchema.index({receiverId: 1, endedAt: 1});
receiverOnlineSessionSchema.index({startedAt: 1, endedAt: 1});

module.exports =
  mongoose.models.ReceiverOnlineSession ||
  mongoose.model('ReceiverOnlineSession', receiverOnlineSessionSchema);
