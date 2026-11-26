const mongoose = require('mongoose');

/** One row per caller per campaign: that caller's progress through the schedule. */
const campaignEnrollmentSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    campaignId: {type: String, required: true, index: true},
    callerId: {type: String, required: true, index: true},
    /** IST date (YYYY-MM-DD) on which the current run started (Day 1). */
    startDate: {type: String, required: true},
    /** Days in the current run (base duration plus any extensions). */
    totalDays: {type: Number, required: true, min: 1},
    /** Day numbers (1-based) already claimed in the current run. */
    claimedDays: {type: [Number], default: []},
    /** IST date of the last claim; used for the one-claim-per-day rule. */
    lastClaimDate: {type: String, default: null},
    status: {
      type: String,
      enum: ['active', 'completed', 'expired'],
      default: 'active',
      index: true,
    },
    rechargeAmountInr: {type: Number, default: 0},
    rechargeOrderIds: {type: [String], default: []},
    rechargeCount: {type: Number, default: 0},
    totalCoinsClaimed: {type: Number, default: 0},
  },
  {timestamps: true},
);

campaignEnrollmentSchema.index({campaignId: 1, callerId: 1}, {unique: true});

module.exports = mongoose.model('CampaignEnrollment', campaignEnrollmentSchema);
