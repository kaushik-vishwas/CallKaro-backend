const Receiver = require('../models/Receiver');
const {config} = require('../config');
const storageService = require('./storage.service');
const policy = require('./otp/policy');

/** Onboarding profile photo limits (receiver onboarding form). */
const ONBOARD_MIN_PHOTOS = 2;
const ONBOARD_MAX_PHOTOS = 7;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const bcrypt = require('bcryptjs');
const {vipProgress} = require('./leaderboard.service');
const EarningLedger = require('../models/EarningLedger');

/** Rupees the receiver earned since local midnight (IST). */
async function earningsTodayInr(receiverId) {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  istNow.setUTCHours(0, 0, 0, 0);
  const start = new Date(istNow.getTime() - IST_OFFSET_MS);
  const [row] = await EarningLedger.aggregate([
    {$match: {receiverId, createdAt: {$gte: start}}},
    {$group: {_id: null, total: {$sum: '$amountInr'}}},
  ]);
  return Math.round((Number(row?.total) || 0) * 100) / 100;
}

function genderLabel(gender) {
  if (!gender) return '';
  return gender.charAt(0).toUpperCase() + gender.slice(1);
}

const KYC_TITLES = {
  aadhaar: 'Aadhar Card',
  pan: 'Pan Card',
  passbook: 'Bank Passbook',
};

function plainDoc(doc) {
  if (!doc) return {};
  if (typeof doc.toObject === 'function') return doc.toObject();
  return doc;
}

function normalizePhotos(photos) {
  if (!Array.isArray(photos)) return [];
  return photos.map(url => storageService.toStorageUrl(url)).slice(0, ONBOARD_MAX_PHOTOS);
}

function normalizeDocuments(documents) {
  if (!Array.isArray(documents)) return [];
  return documents
    .map(raw => {
      const doc = plainDoc(raw);
      const id = String(doc.id || '').trim();
      if (!id) return null;
      return {
        id,
        title: String(doc.title || KYC_TITLES[id] || id).trim(),
        sizeLabel: String(doc.sizeLabel || ''),
        url: storageService.toStorageUrl(doc.url || ''),
        thumbnail: storageService.toStorageUrl(doc.thumbnail || doc.url || ''),
      };
    })
    .filter(Boolean);
}

async function publicOnboardingReceiver(receiver) {
  const photos = await storageService.mapAccessUrls(
    Array.isArray(receiver.photos) ? receiver.photos : [],
  );
  const kyc = receiver.kyc || {};
  const bank = receiver.bank || {};
  const rawDocs = Array.isArray(kyc.documents) ? kyc.documents : [];
  const documents = await Promise.all(
    rawDocs.map(async raw => {
      const doc = plainDoc(raw);
      return {
        id: doc.id,
        title: doc.title || KYC_TITLES[doc.id] || doc.id,
        sizeLabel: doc.sizeLabel || '',
        url: await storageService.toAccessUrl(doc.url || ''),
        thumbnail: await storageService.toAccessUrl(doc.thumbnail || doc.url || ''),
      };
    }),
  );
  const videoUrl = await storageService.toAccessUrl(kyc.videoUrl || '');
  const videoThumb = await storageService.toAccessUrl(
    kyc.videoThumb || photos[0] || '',
  );
  const faceImageUrl = await storageService.toAccessUrl(
    kyc.faceImageUrl || videoThumb || '',
  );

  return {
    id: receiver.id,
    name: receiver.name,
    age: receiver.age,
    gender: genderLabel(receiver.gender),
    level: receiver.level,
    status: receiver.status,
    rejectionReason: receiver.rejectionReason || '',
    adminNotices: (receiver.adminNotices || []).slice(-20).map(notice => ({
      type: notice.type,
      message: notice.message || '',
      createdAt: notice.createdAt,
    })),
    audioVerified: ['passed', 'manual_review'].includes(
      receiver.audioVerification?.status,
    ) || Boolean(receiver.loginGate?.genderAt),
    bio: receiver.bio || '',
    languages: receiver.languages || [],
    photos,
    email: receiver.loginEmail || '',
    phone: receiver.phone || '',
    termsAccepted: Boolean(receiver.termsAcceptedAt),
    bank: {
      holderName: bank.holderName || receiver.name,
      accountNumber: bank.accountNumber || '',
      ifsc: bank.ifsc || '',
      upiId: bank.upiId || '',
    },
    kyc: {
      videoUrl: videoUrl || '',
      videoThumb: videoThumb || '',
      faceImageUrl: faceImageUrl || '',
      documents,
    },
  };
}

async function findByOnboardingToken(token) {
  return Receiver.findOne({onboardingToken: token});
}

/** The web onboarding form link for this receiver (same format the agent panel shares). */
function buildOwnOnboardingLink(receiver) {
  const base = String(config.onboardingBaseUrl || 'http://localhost:5174').replace(/\/$/, '');
  const slug =
    String(receiver.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '') || 'receiver';
  return `${base}/useregistration/${slug}?token=${encodeURIComponent(receiver.onboardingToken)}`;
}

async function getOnboarding(token) {
  const receiver = await findByOnboardingToken(token);
  if (!receiver) {
    return {ok: false, message: 'Onboarding link not found.', status: 404};
  }
  return {ok: true, receiver};
}

async function saveOnboarding(token, payload = {}) {
  const receiver = await findByOnboardingToken(token);
  if (!receiver) {
    return {ok: false, message: 'Onboarding link not found.', status: 404};
  }
  if (!['pending_onboarding', 'draft'].includes(receiver.status)) {
    return {
      ok: false,
      message: 'Profile can no longer be edited from this link.',
      status: 400,
    };
  }

  if (typeof payload.name === 'string' && payload.name.trim()) {
    receiver.name = payload.name.trim();
  }
  if (payload.age !== undefined && payload.age !== null && payload.age !== '') {
    const age = Number(payload.age);
    if (!Number.isInteger(age) || age < 18 || age > 80) {
      return {ok: false, message: 'Age must be between 18 and 80.', status: 400};
    }
    receiver.age = age;
  }
  if (typeof payload.bio === 'string') receiver.bio = payload.bio.trim();
  if (Array.isArray(payload.languages)) {
    receiver.languages = payload.languages
      .map(lang => String(lang || '').trim())
      .filter(Boolean)
      .slice(0, 3);
  }
  if (Array.isArray(payload.photos)) receiver.photos = normalizePhotos(payload.photos);
  if (payload.bank) {
    receiver.bank = {
      holderName: payload.bank.holderName || receiver.name,
      accountNumber: payload.bank.accountNumber || '',
      ifsc: payload.bank.ifsc || '',
      upiId: payload.bank.upiId || '',
    };
  }

  if (payload.contact && typeof payload.contact === 'object') {
    const email = String(payload.contact.email || '').toLowerCase().trim();
    if (!EMAIL_RE.test(email)) {
      return {ok: false, message: 'Enter a valid email address.', status: 400};
    }
    if (email !== receiver.loginEmail) {
      const taken = await findByLoginEmail(email);
      if (taken && taken.id !== receiver.id) {
        return {ok: false, message: 'This email is already in use.', status: 400};
      }
      receiver.loginEmail = email;
    }

    // The phone is verified at sign-up, so it is only checked when the caller sends one.
    if (payload.contact.phone !== undefined) {
      const mobile = policy.normalizeIndianMobile(payload.contact.phone);
      if (!mobile) {
        return {ok: false, message: 'Enter a valid 10-digit mobile number.', status: 400};
      }
      if (mobile !== receiver.phone) {
        if (receiver.phoneVerifiedAt) {
          return {
            ok: false,
            message: 'This mobile number is already verified and cannot be changed here.',
            status: 400,
          };
        }
        receiver.phone = mobile;
      }
    }
  }

  if (payload.termsAccepted === true && !receiver.termsAcceptedAt) {
    receiver.termsAcceptedAt = new Date();
  }

  const nextKyc = {
    videoUrl: receiver.kyc?.videoUrl || '',
    videoThumb: receiver.kyc?.videoThumb || '',
    faceImageUrl: receiver.kyc?.faceImageUrl || '',
    documents: normalizeDocuments(receiver.kyc?.documents || []),
  };
  if (Array.isArray(payload.kyc?.documents)) {
    nextKyc.documents = normalizeDocuments(payload.kyc.documents);
  }
  if (payload.kyc?.videoUrl) {
    nextKyc.videoUrl = storageService.toStorageUrl(payload.kyc.videoUrl);
  }
  if (payload.kyc?.videoThumb) {
    nextKyc.videoThumb = storageService.toStorageUrl(payload.kyc.videoThumb);
  } else if (!nextKyc.videoThumb) {
    const photos = Array.isArray(payload.photos)
      ? normalizePhotos(payload.photos)
      : receiver.photos;
    nextKyc.videoThumb = photos[0] || '';
  }
  if (payload.kyc?.faceImageUrl) {
    nextKyc.faceImageUrl = storageService.toStorageUrl(payload.kyc.faceImageUrl);
  }

  // Video KYC only: block duplicate faces via Rekognition.
  if (payload.kyc?.videoUrl) {
    const faceDedup = require('./faceDedup.service');
    // The KYC video face must match one of the profile photos (checked before indexing).
    const profileMatch = await faceDedup.assertFaceMatchesProfilePhotos({
      faceImageUrl:
        nextKyc.faceImageUrl ||
        faceDedup.resolveFaceImageUrl(receiver, nextKyc),
      photos: receiver.photos,
    });
    if (!profileMatch.ok) {
      return {
        ok: false,
        message: profileMatch.message,
        status: profileMatch.status || 400,
      };
    }
    const check = await faceDedup.assertUniqueKycFace({
      receiver,
      imageUrl:
        nextKyc.faceImageUrl ||
        faceDedup.resolveFaceImageUrl(receiver, nextKyc),
    });
    if (!check.ok) {
      return {
        ok: false,
        message: check.message,
        status: check.status || 409,
      };
    }
    if (check.faceId) {
      receiver.faceId = check.faceId;
      receiver.faceIndexedAt = new Date();
    }
    if (check.faceImageUrl && !nextKyc.faceImageUrl) {
      nextKyc.faceImageUrl = check.faceImageUrl;
    }
  }

  receiver.kyc = nextKyc;

  if (receiver.status === 'draft') receiver.status = 'pending_onboarding';
  await receiver.save();
  return {ok: true, receiver};
}

function validateSubmission(receiver, payload) {
  const photos = payload.photos ?? receiver.photos ?? [];
  const bank = payload.bank ?? receiver.bank ?? {};
  const videoUrl = payload.kyc?.videoUrl || receiver.kyc?.videoUrl || '';

  if (!Array.isArray(photos) || photos.length < ONBOARD_MIN_PHOTOS) {
    return `Upload at least ${ONBOARD_MIN_PHOTOS} profile photos.`;
  }
  if (photos.length > ONBOARD_MAX_PHOTOS) {
    return `You can upload a maximum of ${ONBOARD_MAX_PHOTOS} photos.`;
  }
  const age = receiver.age;
  if (!Number.isInteger(age) || age < 18 || age > 80) {
    return 'Enter your age (18 to 80).';
  }
  if (
    !bank.holderName?.trim() ||
    !bank.accountNumber?.trim() ||
    !bank.ifsc?.trim() ||
    !bank.upiId?.trim()
  ) {
    return 'Complete bank account details.';
  }
  if (!EMAIL_RE.test(String(receiver.loginEmail || ''))) {
    return 'Add a valid email address.';
  }
  if (!policy.normalizeIndianMobile(receiver.phone)) {
    return 'Add a valid 10-digit mobile number.';
  }
  if (!receiver.termsAcceptedAt) {
    return 'Accept the Terms & Conditions to continue.';
  }
  if (!String(videoUrl).trim()) {
    return 'Record or upload a verification video.';
  }
  return null;
}

async function submitOnboarding(token, payload = {}) {
  const receiver = await findByOnboardingToken(token);
  if (!receiver) {
    return {ok: false, message: 'Onboarding link not found.', status: 404};
  }
  if (!['pending_onboarding', 'draft'].includes(receiver.status)) {
    return {
      ok: false,
      message: 'Profile already submitted.',
      status: 400,
    };
  }

  const merged = {
    bio: payload.bio ?? receiver.bio,
    languages: payload.languages ?? receiver.languages,
    photos: payload.photos ?? receiver.photos,
    bank: payload.bank ?? receiver.bank,
    kyc: {
      ...(receiver.kyc?.toObject?.() || receiver.kyc || {}),
      ...(payload.kyc || {}),
    },
  };

  const validationError = validateSubmission(receiver, merged);
  if (validationError) {
    return {ok: false, message: validationError, status: 400};
  }

  const photos = normalizePhotos(merged.photos);
  const documents = normalizeDocuments(merged.kyc.documents || []);
  const videoUrl = storageService.toStorageUrl(merged.kyc.videoUrl);
  const videoThumb = storageService.toStorageUrl(
    merged.kyc.videoThumb || photos[0] || '',
  );
  const faceImageUrl = storageService.toStorageUrl(
    merged.kyc.faceImageUrl || videoThumb || photos[0] || '',
  );

  // Final gate on submit: the audio (voice) check must have passed or been sent for review.
  const audioStatus = receiver.audioVerification?.status;
  // A voice check passed at login (loginGate.genderAt) counts too.
  if (audioStatus !== 'passed' && audioStatus !== 'manual_review' && !receiver.loginGate?.genderAt) {
    return {
      ok: false,
      message: 'Complete the audio verification step before submitting.',
      status: 400,
    };
  }

  // Final gate on submit: the KYC video face must match one of the profile photos.
  const faceDedup = require('./faceDedup.service');
  const profileMatch = await faceDedup.assertFaceMatchesProfilePhotos({
    faceImageUrl: faceImageUrl || faceDedup.resolveFaceImageUrl(receiver, merged.kyc),
    photos,
  });
  if (!profileMatch.ok) {
    return {
      ok: false,
      message: profileMatch.message,
      status: profileMatch.status || 400,
    };
  }

  // Final gate on submit: same face must not belong to another receiver.
  const check = await faceDedup.assertUniqueKycFace({
    receiver,
    imageUrl: faceImageUrl || faceDedup.resolveFaceImageUrl(receiver, merged.kyc),
  });
  if (!check.ok) {
    return {
      ok: false,
      message: check.message,
      status: check.status || 409,
    };
  }

  receiver.bio = String(merged.bio).trim();
  receiver.languages = (Array.isArray(merged.languages) ? merged.languages : [])
    .map(lang => String(lang || '').trim())
    .filter(Boolean)
    .slice(0, 3);
  receiver.photos = photos;
  receiver.bank = {
    holderName: merged.bank.holderName.trim(),
    accountNumber: merged.bank.accountNumber.trim(),
    ifsc: merged.bank.ifsc.trim().toUpperCase(),
    upiId: merged.bank.upiId?.trim() || '',
  };
  receiver.kyc = {
    videoUrl,
    videoThumb,
    faceImageUrl: check.faceImageUrl || faceImageUrl || '',
    documents,
  };
  if (check.faceId) {
    receiver.faceId = check.faceId;
    receiver.faceIndexedAt = new Date();
  }
  receiver.status = 'pending_review';
  receiver.rejectionReason = '';
  receiver.submittedAt = new Date();
  await receiver.save();

  return {ok: true, receiver};
}

/**
 * Onboarding audio step: check the uploaded WAV for speech and gender match.
 * The result is stored on the receiver; submit is blocked until it passes (or goes to review).
 */
async function verifyOnboardingAudio(token, audioBuffer) {
  const receiver = await findByOnboardingToken(token);
  if (!receiver) {
    return {ok: false, message: 'Onboarding link not found.', status: 404};
  }
  if (!['pending_onboarding', 'draft'].includes(receiver.status)) {
    return {
      ok: false,
      message: 'Profile can no longer be edited from this link.',
      status: 400,
    };
  }
  if (config.onboardingVoiceBypass) {
    console.warn('[audio-verify] ONBOARDING_VOICE_BYPASS=true — voice check SKIPPED (testing only).');
    receiver.audioVerification = {
      status: 'passed',
      bypassed: true,
      checkedAt: new Date(),
    };
    await receiver.save();
    return {ok: true, result: receiver.audioVerification};
  }

  const voice = require('./audioVerification.service');
  if (!voice.isConfigured()) {
    console.error(
      `[audio-verify] voice provider "${config.voiceGenderProvider}" is not configured ` +
        '(huggingface needs HF_VOICE_GENDER_ENDPOINT_URL (https) and HF_API_TOKEN; local needs VOICE_GENDER_SERVICE_URL).',
    );
    return {
      ok: false,
      message: 'Voice verification is not set up on the server yet. Please try again later.',
      status: 503,
    };
  }

  let result;
  try {
    result = await voice.evaluateVoice({
      declaredGender: receiver.gender,
      audioBuffer,
    });
  } catch (error) {
    console.error('[audio-verify]', error.message || error);
    return {
      ok: false,
      message: 'Voice verification is temporarily unavailable. Please try again in a moment.',
      status: 503,
    };
  }

  receiver.audioVerification = {...result, checkedAt: new Date()};
  await receiver.save();
  return {ok: true, result: receiver.audioVerification};
}

async function retryOnboarding(token) {
  const receiver = await findByOnboardingToken(token);
  if (!receiver) {
    return {ok: false, message: 'Onboarding link not found.', status: 404};
  }
  if (!['rejected', 'inactive'].includes(receiver.status)) {
    return {
      ok: false,
      message: 'Only rejected or terminated profiles can be resubmitted.',
      status: 400,
    };
  }

  receiver.status = 'pending_onboarding';
  receiver.rejectionReason = '';
  await receiver.save();
  return {ok: true, receiver};
}

function needsPasswordChange(receiver) {
  if (typeof receiver.mustChangePassword === 'boolean') {
    return receiver.mustChangePassword;
  }
  return Boolean(receiver.temporaryPassword);
}

/** Hours needed to complete the current level band (matches product UI). */
const LEVEL_HOUR_TARGETS = {
  1: 48,
  2: 168,
  3: 400,
};

const MAX_RECEIVER_LEVEL = 3;

/**
 * Bump receiver level when lifetime hours cross the current band target.
 * Emits a level_up notification when level increases.
 */
async function maybeLevelUpReceiver(receiverDoc) {
  if (!receiverDoc?.id) {
    return receiverDoc;
  }
  let level = Math.max(1, Number(receiverDoc.level) || 1);
  const hours = Math.max(0, Number(receiverDoc.totalHours) || 0);
  let leveled = false;
  while (level < MAX_RECEIVER_LEVEL) {
    const need = LEVEL_HOUR_TARGETS[level] || Number.POSITIVE_INFINITY;
    if (hours < need) {
      break;
    }
    level += 1;
    leveled = true;
  }
  if (!leveled || level === Number(receiverDoc.level)) {
    return receiverDoc;
  }
  receiverDoc.level = level;
  await receiverDoc.save();
  const notificationService = require('./notification.service');
  notificationService
    .notifyReceiverLevelUp({receiverId: receiverDoc.id, level})
    .catch(() => undefined);
  return receiverDoc;
}

function levelProgress(receiver) {
  const level = Number(receiver.level) || 1;
  const hoursDone = Math.max(0, Number(receiver.totalHours) || 0);
  const hoursTarget = LEVEL_HOUR_TARGETS[level] || LEVEL_HOUR_TARGETS[2];
  const levelProgressPct = Math.min(
    100,
    Math.round((hoursDone / Math.max(hoursTarget, 1)) * 100),
  );
  return {hoursDone, hoursTarget, levelProgressPct};
}

function buildBadges(receiver) {
  const level = Number(receiver.level) || 1;
  const followers = Math.max(0, Number(receiver.followers) || 0);
  const badges = [];
  if (level >= 2) {
    badges.push({id: 'expert', label: 'Expert', tone: 'expert'});
  }
  if (level >= 3 || Number(receiver.totalCalls) >= 100) {
    badges.push({id: 'top', label: 'Top 1%', tone: 'top'});
  }
  badges.push({
    id: 'followers',
    label: `${followers.toLocaleString('en-IN')} Followers`,
    tone: 'followers',
  });
  return badges;
}

function publicReceiverAuth(receiver) {
  const photos = Array.isArray(receiver.photos) ? receiver.photos : [];
  return {
    id: receiver.id,
    name: receiver.name,
    email: receiver.loginEmail || '',
    age: receiver.age,
    gender: genderLabel(receiver.gender),
    level: receiver.level,
    status: receiver.status,
    avatarUrl: photos[0] || '',
    mustChangePassword: needsPasswordChange(receiver),
  };
}

/** Full authenticated profile for receiver app (Profile + Edit Profile). */
async function publicReceiverAppProfile(receiver) {
  const rawPhotos = Array.isArray(receiver.photos) ? receiver.photos : [];
  const photos = await storageService.mapAccessUrls(rawPhotos);
  const progress = levelProgress(receiver);
  const followers = Math.max(0, Number(receiver.followers) || 0);
  const walletBalance = Math.max(0, Number(receiver.walletBalance) || 0);
  const pendingEarnings = Math.max(0, Number(receiver.pendingEarnings) || 0);
  const totalEarned = Math.max(
    0,
    Number(receiver.earnings) || walletBalance + pendingEarnings,
  );

  return {
    ...publicReceiverAuth(receiver),
    phone: receiver.phone || '',
    avatarUrl: photos[0] || '',
    bio: receiver.bio || '',
    languages: Array.isArray(receiver.languages) ? receiver.languages : [],
    photos,
    walletBalance,
    pendingEarnings,
    totalEarned,
    earningsTodayInr: await earningsTodayInr(receiver.id),
    totalHours: progress.hoursDone,
    hoursDone: progress.hoursDone,
    hoursTarget: progress.hoursTarget,
    levelProgressPct: progress.levelProgressPct,
    totalCalls: Number(receiver.totalCalls) || 0,
    profileViews: Math.max(0, Number(receiver.profileViews) || 0),
    followers,
    isOnline: Boolean(receiver.isOnline),
    badges: buildBadges(receiver),
    vipProgress: vipProgress(receiver),
  };
}

async function updateProfile(receiverId, payload = {}) {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  if (typeof payload.bio === 'string') {
    const bio = payload.bio.trim();
    if (bio.length > 250) {
      return {ok: false, message: 'Bio must be 250 characters or less.'};
    }
    receiver.bio = bio;
  }

  if (Array.isArray(payload.languages)) {
    const languages = payload.languages
      .map(lang => String(lang || '').trim())
      .filter(Boolean)
      .slice(0, 3);
    if (!languages.length) {
      return {ok: false, message: 'Select at least one language.'};
    }
    receiver.languages = languages;
  }

  if (Array.isArray(payload.photos)) {
    const photos = normalizePhotos(payload.photos);
    if (photos.length < ONBOARD_MIN_PHOTOS) {
      return {ok: false, message: `Upload at least ${ONBOARD_MIN_PHOTOS} profile photos.`};
    }
    if (photos.length > ONBOARD_MAX_PHOTOS) {
      return {ok: false, message: `You can upload a maximum of ${ONBOARD_MAX_PHOTOS} photos.`};
    }
    receiver.photos = photos;
  }

  await receiver.save();
  return {ok: true, receiver};
}

/** The receiver app pings every 10s while online; no ping for this long means the app is gone. */
const PRESENCE_OFFLINE_AFTER_MS = 5 * 60 * 1000;

/** Records one presence ping from an online receiver's app. */
async function recordPresencePing(receiverId) {
  const now = new Date();
  await Receiver.updateOne(
    {id: String(receiverId), isOnline: true},
    {$set: {lastPingAt: now}},
  );
  return {at: now.toISOString()};
}

/**
 * Marks online receivers offline once their app has stopped pinging for PRESENCE_OFFLINE_AFTER_MS.
 * Receivers who are on a call are left alone. Receivers who never pinged are not touched.
 */
async function markStaleReceiversOffline(now = Date.now()) {
  const cutoff = new Date(now - PRESENCE_OFFLINE_AFTER_MS);
  const stale = await Receiver.find({
    isOnline: true,
    lastPingAt: {$ne: null, $lt: cutoff},
  })
    .select('id')
    .lean();
  if (!stale.length) return 0;
  const ids = stale.map(row => row.id);
  const busyIds = await require('./call.service').getBusyReceiverIds(ids);
  let count = 0;
  for (const id of ids) {
    if (busyIds && busyIds.has(id)) continue;
    const result = await setOnlineStatus(id, false);
    if (result?.ok) count += 1;
  }
  return count;
}

async function setOnlineStatus(receiverId, isOnline) {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  if (receiver.status !== 'active') {
    return {
      ok: false,
      message: 'Only active receivers can go online.',
      status: 400,
    };
  }

  const nextOnline = Boolean(isOnline);
  const wasOnline = Boolean(receiver.isOnline);

  if (nextOnline && !wasOnline) {
    receiver.onlineStartedAt = new Date();
    await require('./receiverOnlineSession.service').trackOnline(
      receiver.id,
      receiver.onlineStartedAt,
    );
  } else if (!nextOnline && wasOnline) {
    try {
      const leaderboardService = require('./leaderboard.service');
      await leaderboardService.accumulateOnlineSession(receiver);
    } catch (err) {
      console.error('[receiver.online.accumulate]', err.message || err);
      receiver.onlineStartedAt = null;
    }
  }

  receiver.isOnline = nextOnline;
  // Pings start only once the app reports in; until then the sweeper leaves this receiver alone.
  receiver.lastPingAt = null;
  await receiver.save();
  // Clear leftover ringing/connected rows so caller feed cannot stick on Busy.
  // Always force-close: toggle is from dashboard/profile, not an in-call UI.
  try {
    const callService = require('./call.service');
    await callService.releaseReceiverForOnline(receiver.id, {force: true});
  } catch (err) {
    console.error('[receiver.online.releaseCalls]', err.message || err);
  }
  try {
    const callQueueService = require('./callQueue.service');
    if (receiver.isOnline) {
      callQueueService.scheduleProcessQueue(receiver.id, 5_000);
    } else {
      callQueueService.cancelScheduledProcess(receiver.id);
    }
  } catch (err) {
    console.error('[receiver.online.queue]', err.message || err);
  }
  try {
    const chatService = require('./chat.service');
    await chatService.broadcastPresenceForUser(
      'receiver',
      receiver.id,
      Boolean(receiver.isOnline),
    );
  } catch (err) {
    console.error('[receiver.online.presence]', err.message || err);
  }
  if (receiver.isOnline) {
    const notificationService = require('./notification.service');
    notificationService
      .notifyFollowersReceiverOnline(receiver)
      .catch(err =>
        console.error('[receiver.online.notify]', err.message || err),
      );
  }
  return {ok: true, receiver};
}

async function logout(receiverId) {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  if (receiver.isOnline) {
    try {
      const leaderboardService = require('./leaderboard.service');
      await leaderboardService.accumulateOnlineSession(receiver);
    } catch {
      receiver.onlineStartedAt = null;
    }
  }
  receiver.isOnline = false;
  await receiver.save();
  try {
    const callQueueService = require('./callQueue.service');
    callQueueService.cancelScheduledProcess(receiver.id);
  } catch {
    /* ignore */
  }
  try {
    const chatService = require('./chat.service');
    await chatService.broadcastPresenceForUser('receiver', receiver.id, false);
  } catch {
    /* ignore */
  }
  return {ok: true, receiver};
}

async function findByLoginEmail(email) {
  return Receiver.findOne({loginEmail: String(email || '').toLowerCase().trim()});
}

async function findById(id) {
  return Receiver.findOne({id});
}

async function login(email, password) {
  const receiver = await findByLoginEmail(email);
  if (!receiver || !receiver.passwordHash) {
    return {ok: false, message: 'Invalid email or password.'};
  }

  const match = await bcrypt.compare(String(password || ''), receiver.passwordHash);
  if (!match) {
    return {ok: false, message: 'Invalid email or password.'};
  }
  if (receiver.deletedAt) {
    return {ok: false, message: 'This account has been deleted.'};
  }
  if (receiver.status === 'inactive') {
    return {ok: false, message: 'Your account has been suspended. Contact support.'};
  }
  if (receiver.status === 'rejected' && receiver.blockedAt) {
    return {ok: false, message: 'Your account has been blocked. Contact support.'};
  }

  return {ok: true, receiver};
}

async function updatePassword(receiverId, newPassword, currentPassword) {
  if (!newPassword || String(newPassword).length < 8) {
    return {ok: false, message: 'Password must be at least 8 characters.'};
  }

  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }

  const requiresCurrent =
    !needsPasswordChange(receiver) && Boolean(receiver.passwordHash);
  if (requiresCurrent) {
    if (!currentPassword) {
      return {ok: false, message: 'Current password is required.'};
    }
    const match = await bcrypt.compare(
      String(currentPassword),
      receiver.passwordHash,
    );
    if (!match) {
      return {ok: false, message: 'Current password is incorrect.'};
    }
  }

  receiver.passwordHash = await bcrypt.hash(String(newPassword), 10);
  receiver.temporaryPassword = '';
  receiver.mustChangePassword = false;
  await receiver.save();
  return {ok: true, receiver};
}

function defaultNotificationPreferences() {
  return {
    incomingCallAlerts: true,
    callReminderAlerts: false,
    withdrawalUpdates: true,
    earningsUpdates: true,
    paymentNotifications: true,
    chatMessages: true,
    accountUpdates: true,
    adminAnnouncements: true,
    promotions: true,
  };
}

function publicNotificationPreferences(receiver) {
  const prefs = receiver.notificationPreferences || {};
  const defaults = defaultNotificationPreferences();
  return {
    incomingCallAlerts:
      typeof prefs.incomingCallAlerts === 'boolean'
        ? prefs.incomingCallAlerts
        : defaults.incomingCallAlerts,
    callReminderAlerts:
      typeof prefs.callReminderAlerts === 'boolean'
        ? prefs.callReminderAlerts
        : defaults.callReminderAlerts,
    withdrawalUpdates:
      typeof prefs.withdrawalUpdates === 'boolean'
        ? prefs.withdrawalUpdates
        : defaults.withdrawalUpdates,
    earningsUpdates:
      typeof prefs.earningsUpdates === 'boolean'
        ? prefs.earningsUpdates
        : defaults.earningsUpdates,
    paymentNotifications:
      typeof prefs.paymentNotifications === 'boolean'
        ? prefs.paymentNotifications
        : defaults.paymentNotifications,
    chatMessages:
      typeof prefs.chatMessages === 'boolean' ? prefs.chatMessages : defaults.chatMessages,
    accountUpdates:
      typeof prefs.accountUpdates === 'boolean' ? prefs.accountUpdates : defaults.accountUpdates,
    adminAnnouncements:
      typeof prefs.adminAnnouncements === 'boolean'
        ? prefs.adminAnnouncements
        : defaults.adminAnnouncements,
    promotions:
      typeof prefs.promotions === 'boolean' ? prefs.promotions : defaults.promotions,
  };
}

async function getNotificationPreferences(receiverId) {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  return {ok: true, preferences: publicNotificationPreferences(receiver)};
}

async function updateNotificationPreferences(receiverId, payload = {}) {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }

  const current = publicNotificationPreferences(receiver);
  const next = {...current};
  for (const key of Object.keys(defaultNotificationPreferences())) {
    if (typeof payload[key] === 'boolean') {
      next[key] = payload[key];
    }
  }
  receiver.notificationPreferences = next;
  await receiver.save();
  return {ok: true, preferences: next};
}

const DELETION_MIN_ACCOUNT_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DELETION_DELAY_MS = 72 * 60 * 60 * 1000;

async function requestAccountDeletion(receiverId, reason = '') {
  const receiver = await findById(receiverId);
  if (!receiver) {
    return {ok: false, message: 'Receiver not found.', status: 404};
  }
  if (receiver.deletedAt) {
    return {ok: false, message: 'This account has already been deleted.', status: 410};
  }
  if (receiver.deletionRequestedAt) {
    return {
      ok: false,
      message: 'Account deletion is already scheduled.',
      status: 409,
    };
  }
  const joinedAt = receiver.createdAt ? new Date(receiver.createdAt).getTime() : Date.now();
  const eligibleAt = new Date(joinedAt + DELETION_MIN_ACCOUNT_AGE_MS);
  if (Date.now() < eligibleAt.getTime()) {
    return {
      ok: false,
      message: `You can request account deletion after ${eligibleAt.toLocaleDateString('en-IN')} (one month after joining).`,
      status: 403,
    };
  }
  const trimmed = String(reason || '').trim();
  if (!trimmed) {
    return {ok: false, message: 'Please select a reason for deletion.'};
  }
  const now = new Date();
  receiver.deletionRequestedAt = now;
  receiver.deletionScheduledAt = new Date(now.getTime() + DELETION_DELAY_MS);
  receiver.deletionReason = trimmed.slice(0, 200);
  receiver.isOnline = false;
  await require('./receiverOnlineSession.service').trackOffline(receiver.id);
  await receiver.save();
  return {ok: true, receiver};
}

/**
 * Caller-facing identity: proxy when enabled, else real profile.
 * Receiver app / agent real profile stay unchanged.
 */
async function getCallerFacingIdentity(receiver) {
  const plain = plainDoc(receiver);
  const proxy = plain.proxyProfile || {};
  const enabled = Boolean(proxy.enabled);
  const proxyName = String(proxy.name || '').trim();
  const proxyPhotos = Array.isArray(proxy.photos)
    ? proxy.photos.filter(Boolean)
    : [];
  const realPhotos = Array.isArray(plain.photos) ? plain.photos.filter(Boolean) : [];

  const name = enabled && proxyName ? proxyName : plain.name || 'Receiver';
  const proxyBio = String(proxy.bio || '').trim();
  const bio =
    enabled && proxyBio
      ? proxyBio
      : String(plain.bio || '').trim();
  const rawPhotos = enabled && proxyPhotos.length ? proxyPhotos : realPhotos;
  const photos = await storageService.mapAccessUrls(rawPhotos);
  const videoUrlRaw = enabled && proxy.videoUrl ? proxy.videoUrl : '';
  const videoThumbRaw =
    enabled && proxy.videoThumb
      ? proxy.videoThumb
      : photos[0] || '';
  const [videoUrl, videoThumb] = await Promise.all([
    videoUrlRaw ? storageService.toAccessUrl(videoUrlRaw) : Promise.resolve(''),
    videoThumbRaw ? storageService.toAccessUrl(videoThumbRaw) : Promise.resolve(''),
  ]);

  return {
    name,
    bio,
    photos,
    imageUrl: photos[0] || '',
    videoUrl: videoUrl || '',
    videoThumb: videoThumb || photos[0] || '',
    usingProxy: Boolean(
      enabled && (proxyName || proxyBio || proxyPhotos.length || videoUrlRaw),
    ),
  };
}

module.exports = {
  recordPresencePing,
  markStaleReceiversOffline,
  getCallerFacingIdentity,
  buildOwnOnboardingLink,
  publicOnboardingReceiver,
  publicReceiverAuth,
  publicReceiverAppProfile,
  getOnboarding,
  saveOnboarding,
  submitOnboarding,
  verifyOnboardingAudio,
  retryOnboarding,
  findByLoginEmail,
  findById,
  login,
  updatePassword,
  updateProfile,
  setOnlineStatus,
  logout,
  getNotificationPreferences,
  updateNotificationPreferences,
  requestAccountDeletion,
  maybeLevelUpReceiver,
  LEVEL_HOUR_TARGETS,
};
