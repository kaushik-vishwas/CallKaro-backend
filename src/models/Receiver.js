const mongoose = require('mongoose');

const bankSchema = new mongoose.Schema(
  {
    holderName: {type: String, default: ''},
    accountNumber: {type: String, default: ''},
    ifsc: {type: String, default: ''},
    upiId: {type: String, default: ''},
    bankName: {type: String, default: ''},
    branch: {type: String, default: ''},
    accountType: {type: String, default: 'Savings'},
  },
  {_id: false},
);

const kycDocumentSchema = new mongoose.Schema(
  {
    id: {type: String, required: true},
    title: {type: String, required: true},
    sizeLabel: {type: String, default: ''},
    url: {type: String, default: ''},
    thumbnail: {type: String, default: ''},
  },
  {_id: false},
);

const kycSchema = new mongoose.Schema(
  {
    videoUrl: {type: String, default: ''},
    videoThumb: {type: String, default: ''},
    /** Face still used for Rekognition (from KYC video frame). */
    faceImageUrl: {type: String, default: ''},
    documents: {type: [kycDocumentSchema], default: []},
  },
  {_id: false},
);

/**
 * Receiver = talent profile managed by an agent.
 * Created from agent-panel with basic info + onboarding link.
 */
const receiverSchema = new mongoose.Schema(
  {
    id: {type: String, required: true, unique: true, index: true},
    agentId: {type: String, required: true, index: true},
    // Self-registered receivers start as 'draft' with no name or age: they are
    // collected in onboarding. Agent-created records always have both.
    name: {type: String, required() { return this.status !== 'draft'; }, trim: true, default: ''},
    // Age is not collected during sign-up; the agent sets it at review, so it is required only after that.
    age: {
      type: Number,
      min: 18,
      max: 80,
      required() {
        return !['draft', 'pending_onboarding', 'pending_review'].includes(this.status);
      },
    },
    /** Set by the agent at creation; age is derived from it. */
    dateOfBirth: {type: Date, default: null},
    gender: {
      type: String,
      enum: ['male', 'female', 'other'],
      required: true,
    },
    /** Default 1 for every new receiver (self-registered or agent-created). Admin/agent may change it. */
    level: {type: Number, enum: [1, 2, 3], required: true, default: 1},
    /** @deprecated Free 5‑min discover uses top leaderboard rankers, not this flag. */
    isSpecial: {type: Boolean, default: false, index: true},
    status: {
      type: String,
      enum: [
        'draft',
        'pending_onboarding',
        'pending_review',
        'agent_approved',
        'active',
        'inactive',
        'rejected',
      ],
      default: 'pending_onboarding',
      index: true,
    },
    onboardingToken: {type: String, required: true, unique: true, index: true},
    loginEmail: {type: String, lowercase: true, trim: true, default: ''},
    /** Verified mobile (unified auth). Optional for legacy receivers until they verify. */
    phone: {type: String, default: ''},
    phoneVerifiedAt: {type: Date, default: null},
    /** When the receiver accepted the Terms & Conditions on the onboarding form. */
    termsAcceptedAt: {type: Date, default: null},
    temporaryPassword: {type: String, default: ''},
    passwordHash: {type: String, default: ''},
    /** True until receiver sets their own password in the app. */
    mustChangePassword: {type: Boolean, default: true},
    bio: {type: String, default: ''},
    languages: {type: [String], default: []},
    photos: {type: [String], default: []},
    /**
     * Caller-facing privacy proxy (agent-managed).
     * When enabled, callers see these fields instead of real name/photos.
     * Receiver app and agent "real profile" stay unchanged.
     */
    proxyProfile: {
      enabled: {type: Boolean, default: false},
      name: {type: String, default: '', trim: true},
      bio: {type: String, default: ''},
      photos: {type: [String], default: []},
      videoUrl: {type: String, default: ''},
      videoThumb: {type: String, default: ''},
    },
    bank: {type: bankSchema, default: () => ({})},
    kyc: {type: kycSchema, default: () => ({})},
    /** AWS Rekognition FaceId from KYC video face frame. */
    faceId: {type: String, default: '', index: true},
    faceIndexedAt: {type: Date, default: null},
    /** Set when the agent approves; admin approval is the final step. */
    agentApprovedAt: {type: Date, default: null},
    /** Result of the onboarding voice/gender check (status: passed | failed | manual_review). */
    audioVerification: {type: mongoose.Schema.Types.Mixed, default: null},
    /** Per-login gate: agentCodeAt and genderAt. Cleared on every login. */
    loginGate: {type: mongoose.Schema.Types.Mixed, default: () => ({})},
    totalHours: {type: Number, default: 0},
    earnings: {type: Number, default: 0},
    /** Available wallet balance (INR). */
    walletBalance: {type: Number, default: 0},
    /** Withdrawal eligibility: set once, when credited coins first reach the threshold. */
    withdrawalEligibleAt: {type: Date, default: null},
    withdrawalEligibleAmountInr: {type: Number, default: 0},
    /** Sum of locked (not yet released) withdrawal holds, in INR. Always <= walletBalance. */
    lockedBalanceInr: {type: Number, default: 0},
    /** Earnings awaiting clearance (INR). */
    pendingEarnings: {type: Number, default: 0},
    totalCalls: {type: Number, default: 0},
    /** Rank metrics (Figma Rank Improvement rules). */
    answeredCalls: {type: Number, default: 0},
    missedCalls: {type: Number, default: 0},
    onlineMinutes: {type: Number, default: 0},
    peakOnlineMinutes: {type: Number, default: 0},
    /** Set when receiver toggles Online — used to accumulate online minutes. */
    onlineStartedAt: {type: Date, default: null},
    /**
     * Today's engagement (online + talk) in minutes — IST day.
     * Ideal profile when ≤ 90 (1.5h); otherwise non-ideal.
     */
    dailyEngagementMinutes: {type: Number, default: 0},
    dailyEngagementDate: {type: String, default: ''},
    /** Start of continuous non-idle (busy) stretch; cleared when idle again. */
    busyStartedAt: {type: Date, default: null},
    profileViews: {type: Number, default: 0},
    followers: {type: Number, default: 0},
    isOnline: {type: Boolean, default: false},
    /** Last chat/socket presence ping — used for Online indicators. */
    chatLastSeenAt: {type: Date, default: null, index: true},
    /** Last ping from the receiver app's online service. Null when not pinging. */
    lastPingAt: {type: Date, default: null},
    /** Last known leaderboard rank (for "moved up" UI). */
    previousRank: {type: Number, default: null},
    notificationPreferences: {
      incomingCallAlerts: {type: Boolean, default: true},
      callReminderAlerts: {type: Boolean, default: false},
      withdrawalUpdates: {type: Boolean, default: true},
      earningsUpdates: {type: Boolean, default: true},
      paymentNotifications: {type: Boolean, default: true},
      chatMessages: {type: Boolean, default: true},
      accountUpdates: {type: Boolean, default: true},
      adminAnnouncements: {type: Boolean, default: true},
      promotions: {type: Boolean, default: true},
    },
    /** Last KYC / verification reminder push (throttled to one every few days). */
    kycReminderAt: {type: Date, default: null},
    deletionRequestedAt: {type: Date, default: null},
    deletionReason: {type: String, default: ''},
    /** Requested deletion is carried out at this time (request + 72h). */
    deletionScheduledAt: {type: Date, default: null, index: true},
    /** Set when the scheduled deletion ran. Record is kept; shown as "deleted" to admins. */
    deletedAt: {type: Date, default: null, index: true},
    /** Current login session. A new login here signs the older one out. */
    activeSessionId: {type: String, default: null},
    submittedAt: {type: Date, default: null},
    activatedAt: {type: Date, default: null},
    rejectionReason: {type: String, default: ''},
    /**
     * Admin decisions shown to the receiver on the onboarding/status page:
     * warnings, approval, rejection, changes requested, block/suspend/activate.
     */
    adminNotices: {
      type: [
        {
          type: {type: String, required: true},
          message: {type: String, default: ''},
          createdAt: {type: Date, default: Date.now},
          _id: false,
        },
      ],
      default: [],
    },
    /**
     * Set when an admin blocks the receiver. Both block and KYC rejection
     * use status 'rejected'; this tells them apart (Blocked vs Rejected).
     */
    blockedAt: {type: Date, default: null},
  },
  {timestamps: true, collection: 'receivers'},
);

module.exports = mongoose.model('Receiver', receiverSchema);
