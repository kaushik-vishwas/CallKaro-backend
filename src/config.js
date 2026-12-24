const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const config = {
  port: Number(process.env.PORT || 5000),
  host: process.env.HOST || '0.0.0.0',
  mongoUri: process.env.MONGODB_URI || '',
  jwtSecret: process.env.JWT_SECRET || 'callkaro-local-dev-secret',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  otpTtlMinutes: Number(process.env.OTP_TTL_MINUTES || 10),
  otpLength: Number(process.env.OTP_LENGTH || 4),
  /**
   * Mobile (SMS) OTP for unified registration. Credentials come only from env;
   * nothing is hardcoded. provider 'dev' is refused when NODE_ENV=production.
   */
  phoneOtp: {
    provider: String(process.env.PHONE_OTP_PROVIDER || 'messagecentral').trim().toLowerCase(),
    ttlMinutes: Number(process.env.PHONE_OTP_TTL_MINUTES || 5),
    /** Dev only: accept any code with the dev provider. Ignored in production. */
    devAcceptAny: String(process.env.PHONE_OTP_DEV_ACCEPT_ANY || '').toLowerCase() === 'true',
    /**
     * Temporary test bypass: these numbers get no SMS and accept PHONE_OTP_TEST_CODE.
     * Only numbers in the list are affected; every other number still uses the provider.
     */
    testNumbers: String(process.env.PHONE_OTP_TEST_NUMBERS || '')
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter(Boolean),
    testCode: String(process.env.PHONE_OTP_TEST_CODE || '').trim(),
    /**
     * Testing only: when OTP_BYPASS=true, any well-formed code is accepted and no
     * SMS is sent (Message Central is skipped). Works in every environment so it
     * can be used on production/staging when explicitly enabled by env.
     */
    bypass: String(process.env.OTP_BYPASS || '').toLowerCase() === 'true',
    maxAttempts: Number(process.env.PHONE_OTP_MAX_ATTEMPTS || 5),
    resendCooldownSeconds: Number(process.env.PHONE_OTP_RESEND_COOLDOWN_SECONDS || 60),
    maxSendsPerPhonePerHour: Number(process.env.PHONE_OTP_MAX_SENDS_PER_PHONE_PER_HOUR || 5),
    maxSendsPerIpPerHour: Number(process.env.PHONE_OTP_MAX_SENDS_PER_IP_PER_HOUR || 20),
    messageCentral: {
      baseUrl: String(process.env.MESSAGE_CENTRAL_BASE_URL || 'https://cpaas.messagecentral.com').replace(/\/$/, ''),
      customerId: String(process.env.MESSAGE_CENTRAL_CUSTOMER_ID || '').trim(),
      /** Base-64 key issued by Message Central for the customer ID. Never logged. */
      key: String(process.env.MESSAGE_CENTRAL_KEY || '').trim(),
      countryCode: String(process.env.MESSAGE_CENTRAL_COUNTRY_CODE || '91').replace(/\D/g, ''),
      otpLength: Number(process.env.MESSAGE_CENTRAL_OTP_LENGTH || 6),
    },
  },
  // Used only when EMAIL is not configured (local fallback)
  devOtp: process.env.DEV_OTP || '1234',
  emailUser: (process.env.EMAIL_USER || '').trim(),
  /** Admin contact shown to suspended users. Falls back to EMAIL_USER if unset. */
  adminContactEmail: (
    process.env.ADMIN_CONTACT_EMAIL ||
    process.env.EMAIL_USER ||
    ''
  ).trim(),
  // Gmail app passwords are often pasted with spaces — strip them
  emailAppPassword: (process.env.EMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
  razorpayKeyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_local_key',
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || 'rzp_test_local_secret',
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  /** Dev-only: allow fake Expo Go signatures. Keep false with real Razorpay keys. */
  razorpayAllowTestBypass:
    String(process.env.RAZORPAY_ALLOW_TEST_BYPASS || '').toLowerCase() ===
    'true',
  /** Seed only: initial coins per ₹100. Edited live in admin (Call Rates tab). */
  coinsPer100Inr: Number(process.env.COINS_PER_100_INR || 2500),
  /**
   * Caller charge / category rate by receiver level (coins per minute).
   * Level 1 = 2000, Level 2 = 1800, Level 3 = 1600.
   */
  receiverCoinRatesByLevel: {
    1: Number(process.env.RECEIVER_COIN_RATE_LEVEL_1 || 2000),
    2: Number(process.env.RECEIVER_COIN_RATE_LEVEL_2 || 1800),
    3: Number(process.env.RECEIVER_COIN_RATE_LEVEL_3 || 1600),
  },
  /**
   * Caller lifetime talk-minute milestones → wallet coin rewards.
   * Thresholds are cumulative connected minutes.
   */
  talkMilestones: [
    {
      minutes: 30,
    },
    {
      minutes: 60,
    },
    {
      minutes: 120,
    },
  ],
  /**
   * VIP subscription plans (INR). Defaults only — the admin Subscriptions tab
   * edits the live values. coinDiscountPercent = reduction on the per-minute
   * coin rate while the plan is active.
   */
  vipPlans: {
    weekly: {
      id: 'weekly',
      label: 'Weekly',
      title: 'Weekly VIP',
      priceInr: Number(process.env.VIP_WEEKLY_PRICE_INR || 499),
      originalInr: Number(process.env.VIP_WEEKLY_ORIGINAL_INR || 499),
      days: Number(process.env.VIP_WEEKLY_DAYS || 7),
      bonusCoins: Number(process.env.VIP_WEEKLY_BONUS_COINS || 1000),
      perDayLabel: '',
      coinDiscountPercent: Number(process.env.VIP_WEEKLY_COIN_DISCOUNT_PERCENT || 10),
      rechargeBonusPercent: Number(process.env.VIP_WEEKLY_RECHARGE_BONUS_PERCENT || 1),
    },
    monthly: {
      id: 'monthly',
      label: 'Monthly',
      title: 'Monthly VIP',
      priceInr: Number(process.env.VIP_MONTHLY_PRICE_INR || 899),
      originalInr: Number(process.env.VIP_MONTHLY_ORIGINAL_INR || 899),
      days: Number(process.env.VIP_MONTHLY_DAYS || 30),
      bonusCoins: Number(process.env.VIP_MONTHLY_BONUS_COINS || 0),
      perDayLabel: '',
      coinDiscountPercent: Number(process.env.VIP_MONTHLY_COIN_DISCOUNT_PERCENT || 20),
      rechargeBonusPercent: Number(process.env.VIP_MONTHLY_RECHARGE_BONUS_PERCENT || 2),
    },
  },
  // Used when generating receiver onboarding links for the agent panel
  onboardingBaseUrl:
    process.env.ONBOARDING_BASE_URL || 'http://localhost:5174',
  // AWS S3 — file storage
  s3Bucket: (process.env.AWS_S3_BUCKET || '').trim(),
  s3Region: (process.env.AWS_S3_REGION || 'ap-south-1').trim(),
  s3AccessKeyId: (process.env.AWS_ACCESS_KEY_ID || '').trim(),
  s3SecretAccessKey: (process.env.AWS_SECRET_ACCESS_KEY || '').trim(),
  s3Endpoint: (process.env.AWS_S3_ENDPOINT || '').trim() || undefined,
  s3CdnUrl: (process.env.AWS_S3_CDN_URL || '').trim() || undefined,
  // Private buckets (default): serve via pre-signed GET URLs.
  // Set AWS_S3_PUBLIC_READ=true only if the bucket/objects are publicly readable.
  s3PublicRead: String(process.env.AWS_S3_PUBLIC_READ || '').toLowerCase() === 'true',
  s3SignedUrlExpires: Number(process.env.AWS_S3_SIGNED_URL_EXPIRES || 604800),

  /**
   * KYC face de-duplication (AWS Rekognition Face Collection).
   * Only runs on receiver onboarding video KYC — other flows untouched.
   */
  rekognitionFaceDedup:
    String(process.env.AWS_REKOGNITION_FACE_DEDUP || 'true').toLowerCase() !==
    'false',
  /**
   * TESTING ONLY: skip the receiver onboarding face checks (video face vs profile
   * photos, and duplicate-face lookup) so any video or photo can move forward.
   */
  onboardingFaceBypass:
    String(process.env.ONBOARDING_FACE_BYPASS || 'false').toLowerCase() === 'true',
  /**
   * TESTING ONLY: skip the receiver onboarding voice (audio gender) check so any
   * recording moves forward. Marks the audio step as passed.
   */
  onboardingVoiceBypass:
    String(process.env.ONBOARDING_VOICE_BYPASS || 'false').toLowerCase() === 'true',
  rekognitionCollectionId: (
    process.env.AWS_REKOGNITION_COLLECTION_ID || 'callkaro-receivers'
  ).trim(),
  rekognitionFaceMatchThreshold: Number(
    process.env.AWS_REKOGNITION_FACE_MATCH_THRESHOLD || 95,
  ),
  /** KYC video face must match at least one profile photo at this similarity. */
  rekognitionProfileMatchThreshold: Number(
    process.env.AWS_REKOGNITION_PROFILE_MATCH_THRESHOLD || 80,
  ),
  rekognitionRegion: (
    process.env.AWS_REKOGNITION_REGION ||
    process.env.AWS_S3_REGION ||
    'ap-south-1'
  ).trim(),

  /**
   * Receiver onboarding audio check. Calls the local voice-service (voice-service/app.py),
   * which runs a free open-source model on this machine. Fails closed if it is unreachable.
   */
  voiceGenderServiceUrl: (
    process.env.VOICE_GENDER_SERVICE_URL || 'http://127.0.0.1:8001/classify'
  ).trim(),
  /**
   * 'huggingface' = our dedicated Hugging Face Inference Endpoint running the age/gender model
   *   (needs HF_VOICE_GENDER_ENDPOINT_URL over https and HF_API_TOKEN; nothing is installed here).
   * 'local' = the voice-service process at VOICE_GENDER_SERVICE_URL (development only).
   * Unknown values are a configuration error, never a silent fallback.
   */
  voiceGenderProvider: (process.env.VOICE_GENDER_PROVIDER || 'local').trim().toLowerCase(),
  hfVoiceGenderEndpointUrl: (process.env.HF_VOICE_GENDER_ENDPOINT_URL || '').trim(),
  hfApiToken: (process.env.HF_API_TOKEN || '').trim(),
  /** Minimum confidence for a female/male decision (female is the model's weaker side). */
  voiceGenderMinConfidence: Number(process.env.VOICE_GENDER_FEMALE_MIN_CONFIDENCE || 0.7),
  voiceGenderTimeoutMs: Number(process.env.VOICE_GENDER_TIMEOUT_MS || 120000),
  /**
   * required = gender must match (fails closed). off = skip the model; speech/length checks still apply.
   * RECEIVER_VOICE_GENDER_VERIFICATION_MODE takes precedence over VOICE_GENDER_VERIFICATION_MODE.
   */
  voiceGenderVerificationMode: (
    process.env.RECEIVER_VOICE_GENDER_VERIFICATION_MODE ||
    process.env.VOICE_GENDER_VERIFICATION_MODE ||
    'required'
  )
    .trim()
    .toLowerCase(),
  audioMinSeconds: Number(process.env.AUDIO_MIN_SECONDS || 10),
  audioMinVoicedRatio: Number(process.env.AUDIO_MIN_VOICED_RATIO || 0.2),
  audioSilenceRms: Number(process.env.AUDIO_SILENCE_RMS || 0.02),
  uploadMaxAudioMb: Number(process.env.UPLOAD_MAX_AUDIO_MB || 10),

  /**
   * Video calling media provider.
   * VIDEO_CALL_PROVIDER=auto|mock|agora
   * auto = use Agora when AGORA_APP_ID + AGORA_APP_CERTIFICATE are set.
   */
  videoCallProvider: (process.env.VIDEO_CALL_PROVIDER || 'auto').trim(),
  agoraAppId: (process.env.AGORA_APP_ID || '').trim(),
  agoraAppCertificate: (process.env.AGORA_APP_CERTIFICATE || '').trim(),
  /** RTC token lifetime in seconds (default 6h). */
  agoraTokenTtlSeconds: Number(process.env.AGORA_TOKEN_TTL_SECONDS || 21600),
  /**
   * Quick login: one verified caller per device IP (quick.*@callkaro.dev).
   * Always on. QUICK_LOGIN_ALLOWED_IPS (comma-separated) limits it to those
   * client IPs; empty means any IP may use it.
   */
  quickLoginAllowedIps: (process.env.QUICK_LOGIN_ALLOWED_IPS || '')
    .split(',')
    .map(ip => ip.trim())
    .filter(Boolean),
};

if (!config.mongoUri) {
  console.warn('Warning: MONGODB_URI is not set in .env');
}
if (!config.emailUser || !config.emailAppPassword) {
  console.warn(
    'Warning: EMAIL_USER / EMAIL_APP_PASSWORD not set — OTP will be logged to console',
  );
}
if (!config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
  console.warn(
    'Warning: AWS S3 is not fully configured — set AWS_S3_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY in .env',
  );
}
if (config.agoraAppId && config.agoraAppCertificate) {
  console.log(
    `[video] Agora credentials loaded (provider mode: ${config.videoCallProvider})`,
  );
} else {
  console.warn(
    '[video] AGORA_APP_ID / AGORA_APP_CERTIFICATE not set — video calls use mock media',
  );
}

module.exports = { config };
