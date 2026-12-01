const mongoose = require('mongoose');

/** One Expo push token per installed caller app. A caller can have several devices. */
const pushDeviceTokenSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    callerId: {type: String, required: true, index: true},
    token: {type: String, required: true, unique: true, index: true},
    platform: {type: String, enum: ['android', 'ios', 'unknown'], default: 'unknown'},
    /** False once Expo reports the device as unregistered, or the caller logs out. */
    active: {type: Boolean, default: true, index: true},
    lastSeenAt: {type: Date, default: Date.now},
    failureCount: {type: Number, default: 0},
    lastError: {type: String, default: ''},
  },
  {timestamps: true},
);

pushDeviceTokenSchema.index({callerId: 1, active: 1});

module.exports = mongoose.model('PushDeviceToken', pushDeviceTokenSchema);
