const mongoose = require('mongoose');

/**
 * Agent = web panel user who onboards and manages receivers.
 */
const agentSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    name: {type: String, required: true, trim: true},
    phone: {type: String, default: ''},
    location: {type: String, default: '', trim: true},
    /**
     * Max receiver profiles this agent may create (rejected ones don't
     * count). null = no limit (agents created before this field existed).
     */
    profileLimit: {type: Number, default: null, min: 1},
    /** Agreed per-minute charge in INR — recorded for admin reference. */
    perMinuteCharge: {type: Number, default: null, min: 0},
    agentCode: {type: String, required: true, unique: true, trim: true},
    avatarUrl: {type: String, default: ''},
    passwordHash: {type: String, required: true},
    isActive: {type: Boolean, default: true},
    /** Current login session. A new login here signs the older one out. */
    activeSessionId: {type: String, default: null},
    /** Cumulative agent share of receiver INR earnings (20%). */
    earnings: {type: Number, default: 0},
  },
  {timestamps: true, collection: 'agents'},
);

module.exports = mongoose.model('Agent', agentSchema);
