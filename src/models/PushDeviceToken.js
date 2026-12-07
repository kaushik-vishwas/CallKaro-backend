const mongoose = require('mongoose');

/**
 * One Expo push token per installed app. A caller or receiver can have several devices.
 * Caller rows carry callerId; receiver rows carry receiverId (ownerType 'receiver').
 */
const pushDeviceTokenSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    ownerType: {type: String, enum: ['caller', 'receiver'], default: 'caller', index: true},
    callerId: {type: String, index: true},
    receiverId: {type: String, index: true},
    token: {type: String, required: true, unique: true, index: true},
    platform: {type: String, enum: ['android', 'ios', 'unknown'], default: 'unknown'},
    /** False once Expo reports the device as unregistered, or the user logs out. */
    active: {type: Boolean, default: true, index: true},
    lastSeenAt: {type: Date, default: Date.now},
    failureCount: {type: Number, default: 0},
    lastError: {type: String, default: ''},
  },
  {timestamps: true},
);

pushDeviceTokenSchema.index({callerId: 1, active: 1});
pushDeviceTokenSchema.index({receiverId: 1, active: 1});

module.exports = mongoose.model('PushDeviceToken', pushDeviceTokenSchema);
