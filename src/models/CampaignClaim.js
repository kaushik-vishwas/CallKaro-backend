const mongoose = require('mongoose');

/** Ledger of promotional coins credited by a campaign day claim. Immutable. */
const campaignClaimSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    enrollmentId: {type: String, required: true, index: true},
    campaignId: {type: String, required: true, index: true},
    campaignName: {type: String, default: ''},
    callerId: {type: String, required: true, index: true},
    /** Day number within the run (1-based). */
    day: {type: Number, required: true},
    coins: {type: Number, required: true, min: 0},
    /** IST date the claim was made. */
    claimDate: {type: String, required: true},
    runStartDate: {type: String, default: null},
  },
  {timestamps: true},
);

campaignClaimSchema.index({enrollmentId: 1, day: 1}, {unique: true});

module.exports = mongoose.model('CampaignClaim', campaignClaimSchema);
