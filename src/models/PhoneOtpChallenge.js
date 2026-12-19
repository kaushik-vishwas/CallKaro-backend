const mongoose = require('mongoose');

/**
 * One mobile OTP send. Holds the provider verificationId (or, for the dev
 * provider only, a keyed hash of the code) and, for registration, the pending
 * account data. Pending password is stored only as a bcrypt hash.
 * Documents are removed by TTL (purgeAt).
 */
const phoneOtpChallengeSchema = new mongoose.Schema(
  {
    phone: {type: String, required: true, index: true},
    purpose: {type: String, required: true, enum: ['register', 'verify-phone', 'login']},
    provider: {type: String, default: ''},
    verificationId: {type: String, default: ''},
    codeHash: {type: String, default: ''},
    attempts: {type: Number, default: 0},
    expiresAt: {type: Date, required: true},
    verifiedAt: {type: Date, default: null},
    consumedAt: {type: Date, default: null},
    ip: {type: String, default: ''},
    /** Purpose-specific data: registration {gender, email, passwordHash} or verify-phone {role, userId}. */
    pending: {type: mongoose.Schema.Types.Mixed, default: null},
    purgeAt: {type: Date, required: true},
  },
  {timestamps: true},
);

phoneOtpChallengeSchema.index({phone: 1, purpose: 1, createdAt: -1});
phoneOtpChallengeSchema.index({ip: 1, createdAt: -1});
phoneOtpChallengeSchema.index({purgeAt: 1}, {expireAfterSeconds: 0});

module.exports = mongoose.model('PhoneOtpChallenge', phoneOtpChallengeSchema, 'phone_otp_challenges');
