const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const {v4: uuidv4} = require('uuid');
const {generateCallerName} = require('../utils/callerName');
const {config} = require('../config');
const {getPlatformNumber} = require('./platformSettings.service');
const {sendOtpEmail, isEmailConfigured} = require('./email.service');
const Caller = require('../models/Caller');
const Otp = require('../models/Otp');
const Order = require('../models/Order');
const Receiver = require('../models/Receiver');
const storageService = require('./storage.service');

function todayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function startOfUtcDay(date) {
  const d = new Date(date);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Day 1 = account creation day; returns 1..N (may be > 7). */
const MILESTONE_COIN_KEYS = {30: 'milestone30Coins', 60: 'milestone60Coins', 120: 'milestone120Coins'};

function talkMilestoneDefs() {
  return (config.talkMilestones || []).map(row => ({
    minutes: Number(row.minutes),
    coins: getPlatformNumber(MILESTONE_COIN_KEYS[Number(row.minutes)]),
  }));
}

function buildMilestonesSnapshot(caller) {
  const lifetimeSeconds = Math.max(0, Number(caller.lifetimeTalkSeconds || 0));
  const lifetimeMinutes = Math.floor(lifetimeSeconds / 60);
  const claimed = new Set(
    (Array.isArray(caller.claimedTalkMilestones)
      ? caller.claimedTalkMilestones
      : []
    ).map(Number),
  );
  const items = talkMilestoneDefs().map(def => {
    const unlocked = lifetimeMinutes >= def.minutes;
    const isClaimed = claimed.has(def.minutes);
    return {
      minutes: def.minutes,
      coins: def.coins,
      unlocked,
      claimed: isClaimed,
      claimable: unlocked && !isClaimed,
    };
  });
  const nextClaimable = items.find(item => item.claimable) || null;
  return {
    lifetimeTalkSeconds: lifetimeSeconds,
    lifetimeTalkMinutes: lifetimeMinutes,
    items,
    nextClaimable,
  };
}

/**
 * After a connected call ends: accumulate talk time and notify newly unlocked milestones.
 * Mutates + saves caller.
 */
function buildRewardsSnapshot(caller) {
  return {
    walletCoins: walletTotal(caller),
    welcomeTalkMinutes: Number(caller.welcomeTalkMinutes || 0),
    welcomeTalkClaimed: Boolean(caller.welcomeTalkClaimed),
    rewardCoins: Number(caller.rewardCoins || 0),
    rewardCoinsDate: caller.rewardCoinsDate || null,
  };
}

async function recordTalkTimeAndUnlockMilestones(callerId, durationSeconds) {
  const added = Math.max(0, Math.floor(Number(durationSeconds) || 0));
  if (!callerId || added <= 0) {
    return null;
  }
  const caller = await findUserById(callerId);
  if (!caller) {
    return null;
  }

  const beforeMinutes = Math.floor(
    Math.max(0, Number(caller.lifetimeTalkSeconds || 0)) / 60,
  );
  caller.lifetimeTalkSeconds =
    Math.max(0, Number(caller.lifetimeTalkSeconds || 0)) + added;
  const afterMinutes = Math.floor(caller.lifetimeTalkSeconds / 60);

  const notified = new Set(
    (Array.isArray(caller.notifiedTalkMilestones)
      ? caller.notifiedTalkMilestones
      : []
    ).map(Number),
  );
  const newlyUnlocked = [];

  for (const def of talkMilestoneDefs()) {
    if (
      beforeMinutes < def.minutes &&
      afterMinutes >= def.minutes &&
      !notified.has(def.minutes)
    ) {
      newlyUnlocked.push(def);
      notified.add(def.minutes);
    }
  }

  caller.notifiedTalkMilestones = Array.from(notified);
  await caller.save();

  if (newlyUnlocked.length) {
    const notificationService = require('./notification.service');
    for (const def of newlyUnlocked) {
      const ready = def.minutes === 60;
      notificationService
        .createForCaller({
          callerId,
          type: 'milestone_unlocked',
          title: ready
            ? `${def.minutes}-minute reward ready`
            : `${def.minutes}-minute milestone unlocked`,
          body: ready
            ? `Your ${def.minutes}-minute milestone reward is ready to claim. ${def.coins} Coins`
            : `Congratulations! You've unlocked your ${def.minutes}-minute reward. ${def.coins} Coins`,
          data: {
            minutes: def.minutes,
            coins: def.coins,
            lifetimeTalkMinutes: afterMinutes,
          },
        })
        .catch(() => undefined);
    }
  }

  return buildMilestonesSnapshot(caller);
}

async function getMilestonesStatus(userId) {
  const caller = await findUserById(userId);
  if (!caller) {
    return null;
  }
  return buildMilestonesSnapshot(caller);
}

async function claimTalkMilestone(userId, minutesInput) {
  const minutes = Number(minutesInput);
  const def = talkMilestoneDefs().find(row => row.minutes === minutes);
  if (!def) {
    return {ok: false, message: 'Unknown milestone.'};
  }

  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  const lifetimeMinutes = Math.floor(
    Math.max(0, Number(caller.lifetimeTalkSeconds || 0)) / 60,
  );
  if (lifetimeMinutes < def.minutes) {
    return {
      ok: false,
      message: `Complete ${def.minutes} talk minutes to unlock this reward.`,
    };
  }

  const claimed = Array.isArray(caller.claimedTalkMilestones)
    ? [...caller.claimedTalkMilestones]
    : [];
  if (claimed.map(Number).includes(def.minutes)) {
    return {ok: false, message: 'Milestone already claimed.'};
  }

  claimed.push(def.minutes);
  caller.claimedTalkMilestones = claimed;
  caller.coins = Number(caller.coins || 0) + def.coins;

  const notified = new Set(
    (Array.isArray(caller.notifiedTalkMilestones)
      ? caller.notifiedTalkMilestones
      : []
    ).map(Number),
  );
  notified.add(def.minutes);
  caller.notifiedTalkMilestones = Array.from(notified);
  await caller.save();

  const notificationService = require('./notification.service');
  notificationService
    .createForCaller({
      callerId: userId,
      type: 'milestone_claimed',
      title: 'Reward Claimed!',
      body: `${def.coins} coins added to your wallet for the ${def.minutes}-minute milestone.`,
      data: {
        minutes: def.minutes,
        coins: def.coins,
        coinBalance: walletTotal(caller),
      },
    })
    .catch(() => undefined);

  return {
    ok: true,
    data: {
      minutes: def.minutes,
      coinsAdded: def.coins,
      coinBalance: walletTotal(caller),
      milestones: buildMilestonesSnapshot(caller),
      message: `${def.coins} coins added to your wallet.`,
    },
  };
}

function getVipSnapshot(caller, now = new Date()) {
  const expiresAt = caller.vipExpiresAt ? new Date(caller.vipExpiresAt) : null;
  const isVip = Boolean(expiresAt && expiresAt.getTime() > now.getTime());
  return {
    isVip,
    vipPlan: isVip ? caller.vipPlan || null : null,
    vipExpiresAt: isVip && expiresAt ? expiresAt.toISOString() : null,
  };
}

const {getCallerLevelFromLifetime} = require('./callerLevels');

/** Caller level from lifetime recharged coins (ladder in callerLevels.js). */
function getCallerLevelSnapshot(caller) {
  const snap = getCallerLevelFromLifetime(caller.lifetimeRechargedCoins);
  return {
    level: snap.level,
    levelProgress: snap.levelProgress,
    coinsToNext: snap.coinsToNext,
    lifetimeRechargedCoins: snap.lifetimeRechargedCoins,
  };
}

/** Balance shown to the caller: paid coins plus recharge-campaign (promo) coins. */
function walletTotal(caller) {
  return Number(caller.coins || 0) + Number(caller.promoCoins || 0);
}

function publicUser(caller) {
  const rewards = buildRewardsSnapshot(caller);
  const vip = getVipSnapshot(caller);
  const level = getCallerLevelSnapshot(caller);
  return {
    id: caller.id,
    name: caller.name,
    email: caller.email,
    phone: caller.phone || '',
    avatarUrl: caller.profile || caller.avatarUrl || '',
    profile: caller.profile || caller.avatarUrl || '',
    coins: rewards.walletCoins,
    isVerified: Boolean(caller.isVerified),
    welcomeTalkMinutes: rewards.welcomeTalkMinutes,
    welcomeTalkClaimed: rewards.welcomeTalkClaimed,
    rewardCoins: rewards.rewardCoins,
    rewardCoinsDate: rewards.rewardCoinsDate,
    isVip: vip.isVip,
    vipPlan: vip.vipPlan,
    vipExpiresAt: vip.vipExpiresAt,
    level: level.level,
    levelProgress: level.levelProgress,
    coinsToNextLevel: level.coinsToNext,
    lifetimeRechargedCoins: level.lifetimeRechargedCoins,
  };
}

function listVipPlans() {
  // Admin-managed plans (VIP Plans page); only active ones are offered.
  return require('./vipPlans.service').listActiveVipPlansForCaller();
}

async function getVipStatus(userId) {
  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }
  const vip = getVipSnapshot(caller);
  return {
    ok: true,
    data: {
      ...vip,
      plans: listVipPlans(),
    },
  };
}

async function activateVip(userId, planId) {
  const plan = require('./vipPlans.service').getVipPlan(planId);
  if (!plan || plan.status !== 'active') {
    return {ok: false, message: 'This VIP plan is not available. Choose another plan.'};
  }

  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  const now = new Date();
  const currentExpiry = caller.vipExpiresAt
    ? new Date(caller.vipExpiresAt)
    : null;
  const base =
    currentExpiry && currentExpiry.getTime() > now.getTime()
      ? currentExpiry
      : now;
  const expiresAt = new Date(base.getTime() + plan.days * 24 * 60 * 60 * 1000);

  caller.vipPlan = plan.id;
  caller.vipExpiresAt = expiresAt;

  const bonusCoins = Number(plan.bonusCoins || 0);
  if (bonusCoins > 0) {
    caller.coins = Number(caller.coins || 0) + bonusCoins;
  }

  await caller.save();

  const vip = getVipSnapshot(caller);
  const notificationService = require('./notification.service');
  notificationService
    .createForCaller({
      callerId: userId,
      type: 'vip_success',
      title: 'VIP activated',
      body: `${plan.title} is active until ${expiresAt.toISOString().slice(0, 10)}.`,
      data: {
        planId: plan.id,
        expiresAt: expiresAt.toISOString(),
        bonusCoins,
      },
      pushKey: `vip:${userId}:${expiresAt.toISOString()}`,
    })
    .catch(() => undefined);

  return {
    ok: true,
    data: {
      ...vip,
      plan: {
        id: plan.id,
        label: plan.label,
        title: plan.title,
        priceInr: plan.priceInr,
        originalInr: plan.originalInr,
        days: plan.days,
        bonusCoins,
      },
      bonusCoinsAdded: bonusCoins,
      coins: walletTotal(caller),
      message: `${plan.title} activated until ${expiresAt.toISOString().slice(0, 10)}.`,
    },
  };
}

function generateOtp() {
  const length = config.otpLength || 4;
  const max = 10 ** length;
  const num = crypto.randomInt(0, max);
  return String(num).padStart(length, '0');
}

async function findUserByEmail(email) {
  return Caller.findOne({email: String(email).toLowerCase()});
}

async function findUserById(id) {
  return Caller.findOne({id});
}

async function saveOtp(email, purpose) {
  // Placeholders in .env must not count as "configured" — they hang SMTP and break signup.
  const hasEmailConfig = isEmailConfigured();
  // The fixed DEV_OTP is only a local fallback. Production never uses it.
  const otp =
    hasEmailConfig || process.env.NODE_ENV === 'production' ? generateOtp() : config.devOtp;
  const expiresAt = new Date(Date.now() + config.otpTtlMinutes * 60 * 1000);
  const normalizedEmail = email.toLowerCase();

  await Otp.findOneAndUpdate(
    {email: normalizedEmail, purpose},
    {email: normalizedEmail, purpose, otp, expiresAt},
    {upsert: true, new: true, setDefaultsOnInsert: true},
  );

  const emailResult = await sendOtpEmail({
    to: normalizedEmail,
    otp,
    purpose,
  });

  if (process.env.NODE_ENV === 'production' === false) {
    console.log(
      `[OTP] ${purpose} for ${email}: ${otp} (expires in ${config.otpTtlMinutes}m, emailed=${emailResult.sent})`,
    );
  }

  return {
    // Never returned to the client. The code only goes by email.
    otp: undefined,
    otpExpiresInMinutes: config.otpTtlMinutes,
    emailSent: emailResult.sent,
  };
}

async function verifyStoredOtp(email, otp, purpose) {
  const record = await Otp.findOne({
    email: String(email).toLowerCase(),
    purpose,
  });

  if (!record) {
    return {ok: false, message: 'OTP not found. Please request a new one.'};
  }
  if (Date.now() > new Date(record.expiresAt).getTime()) {
    return {ok: false, message: 'OTP expired. Please request a new one.'};
  }
  const cleaned = String(otp ?? '').replace(/\D/g, '').trim();
  if (String(record.otp).trim() !== cleaned) {
    return {ok: false, message: 'Invalid OTP.'};
  }

  await Otp.deleteOne({_id: record._id});
  return {ok: true};
}

async function createPendingUser({email, password}) {
  const existing = await findUserByEmail(email);
  if (existing && existing.isVerified) {
    throw new Error('Account already exists with this email.');
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const normalizedEmail = email.toLowerCase();
  // One stable system name per caller: never regenerate a name the account already has.
  const name = existing?.name && String(existing.name).trim()
    ? existing.name
    : generateCallerName();

  if (existing) {
    existing.name = name;
    existing.passwordHash = passwordHash;
    existing.isVerified = false;
    await existing.save();
    return existing;
  }

  return Caller.create({
    id: uuidv4(),
    email: normalizedEmail,
    name,
    phone: '',
    profile: '',
    avatarUrl: '',
    passwordHash,
    coins: 0,
    isVerified: false,
  });
}

async function verifyUserSignup(email) {
  const caller = await findUserByEmail(email);
  if (!caller) {
    return null;
  }
  caller.isVerified = true;
  await caller.save();
  return caller;
}

async function validateLogin(email, password) {
  const caller = await findUserByEmail(email);
  if (!caller || !caller.isVerified) {
    return {ok: false, message: 'Invalid email or password.'};
  }
  if (caller.deletedAt) {
    return {ok: false, message: 'This account has been deleted.'};
  }
  if (caller.isBlocked) {
    return {
      ok: false,
      message: 'Your account has been blocked. Contact support.',
    };
  }
  if (caller.isSuspended) {
    return {
      ok: false,
      message: 'Your account has been suspended. Contact support.',
    };
  }
  const match = await bcrypt.compare(password, caller.passwordHash);
  if (!match) {
    return {ok: false, message: 'Invalid email or password.'};
  }
  return {ok: true, user: caller};
}

function sanitizeDeviceIp(raw) {
  const value = String(raw || '')
    .trim()
    .replace(/^::ffff:/i, '');
  if (!value || value === '127.0.0.1' || value === '::1') {
    return '';
  }
  if (!/^[0-9a-fA-F:.]+$/.test(value)) {
    return '';
  }
  return value.slice(0, 45);
}

function resolveQuickLoginIp(deviceIp, req) {
  const fromBody = sanitizeDeviceIp(deviceIp);
  if (fromBody) {
    return fromBody;
  }
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (forwarded) {
    const candidate = sanitizeDeviceIp(String(forwarded).split(',')[0]);
    if (candidate) {
      return candidate;
    }
  }
  return sanitizeDeviceIp(req?.socket?.remoteAddress);
}

function quickLoginEmail(deviceIp) {
  const slug = String(deviceIp).replace(/[:.]/g, '-');
  return `quick.${slug}@callkaro.dev`;
}

function quickLoginPassword(deviceIp) {
  return crypto
    .createHmac('sha256', config.jwtSecret)
    .update(`quick-login:${deviceIp}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Quick login is allowed from any IP unless QUICK_LOGIN_ALLOWED_IPS is set.
 * Checks the real client IP (req.ip, set from the proxy chain), not the IP the
 * client sends in its body, which the client can change.
 */
function isQuickLoginAllowed(req) {
  const allowed = config.quickLoginAllowedIps || [];
  if (!allowed.length) return true;
  const raw = String(req?.ip || req?.socket?.remoteAddress || '');
  const clientIp = raw.replace(/^::ffff:/, '');
  return allowed.some(ip => ip.replace(/^::ffff:/, '') === clientIp);
}

/**
 * Find or create a verified caller tied to one device IP.
 * Each IP gets its own account — other devices are unaffected.
 */
async function quickLogin(deviceIp, req) {
  if (!isQuickLoginAllowed(req)) {
    return {
      ok: false,
      message: 'Quick login is not allowed from this network.',
      status: 403,
    };
  }

  const ip = resolveQuickLoginIp(deviceIp, req);
  if (!ip) {
    return {
      ok: false,
      message:
        'Could not detect this device IP. Connect to Wi‑Fi and try again.',
      status: 400,
    };
  }

  const email = quickLoginEmail(ip);
  const password = quickLoginPassword(ip);
  let caller = await findUserByEmail(email);

  if (!caller) {
    const passwordHash = await bcrypt.hash(password, 10);
    caller = await Caller.create({
      id: uuidv4(),
      email,
      name: generateCallerName(),
      phone: '',
      profile: '',
      avatarUrl: '',
      passwordHash,
      coins: 0,
      isVerified: true,
    });
  } else {
    if (!caller.isVerified) {
      caller.isVerified = true;
    }
    // Older quick-login accounts were named "Quick <ip>": give them a system name too.
    if (/^Quick\s/.test(String(caller.name || ''))) {
      caller.name = generateCallerName();
    }
    const passwordHash = await bcrypt.hash(password, 10);
    if (!(await bcrypt.compare(password, caller.passwordHash))) {
      caller.passwordHash = passwordHash;
    }
    await caller.save();
  }

  if (caller.isBlocked) {
    return {
      ok: false,
      message: 'Your account has been blocked. Contact support.',
      status: 403,
    };
  }
  if (caller.isSuspended) {
    return {
      ok: false,
      message: 'Your account has been suspended. Contact support.',
      status: 403,
    };
  }

  return {
    ok: true,
    user: caller,
    email,
    password,
    deviceIp: ip,
  };
}

async function setPassword(email, newPassword) {
  const caller = await findUserByEmail(email);
  if (!caller) {
    return null;
  }
  caller.passwordHash = await bcrypt.hash(newPassword, 10);
  caller.isVerified = true;
  await caller.save();
  return caller;
}

async function updatePassword(userId, currentPassword, newPassword) {
  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }
  const match = await bcrypt.compare(currentPassword, caller.passwordHash);
  if (!match) {
    return {ok: false, message: 'Current password is incorrect.'};
  }
  caller.passwordHash = await bcrypt.hash(newPassword, 10);
  await caller.save();
  return {ok: true, user: caller};
}

async function editProfile(userId, {name, profile}) {
  const caller = await findUserById(userId);
  if (!caller) {
    return null;
  }
  if (typeof name === 'string' && name.trim()) {
    caller.name = name.trim();
  }
  if (typeof profile === 'string') {
    caller.profile = profile;
    caller.avatarUrl = profile;
  }
  await caller.save();
  return caller;
}

/**
 * Claim day's free check-in coins (NOT wallet coins).
 * Fresh 1600 each day; previous day's unused balance is replaced/expired.
 * Available only for 7 days from account creation.
 */
/**
 * Claim welcome free talk minutes (NOT wallet coins).
 * One-time grant after registration.
 */
async function claimWelcomeTalk(userId) {
  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  if (caller.welcomeTalkClaimed && Number(caller.welcomeTalkMinutes || 0) > 0) {
    return {
      ok: true,
      data: {
        alreadyClaimed: true,
        welcomeTalkMinutes: caller.welcomeTalkMinutes,
        welcomeTalkClaimed: true,
      },
    };
  }

  if (caller.welcomeTalkClaimed && Number(caller.welcomeTalkMinutes || 0) <= 0) {
    return {
      ok: true,
      data: {
        alreadyClaimed: true,
        welcomeTalkMinutes: 0,
        welcomeTalkClaimed: true,
        exhausted: true,
      },
    };
  }

  const minutes = getPlatformNumber('welcomeFreeMinutes');
  caller.welcomeTalkMinutes = minutes;
  caller.welcomeTalkClaimed = true;
  await caller.save();

  return {
    ok: true,
    data: {
      alreadyClaimed: false,
      welcomeTalkMinutes: minutes,
      welcomeTalkClaimed: true,
      message: `${minutes} free talk minutes activated.`,
    },
  };
}

/**
 * Consume welcome free talk minutes during a call.
 * When remaining hits 0, client should show recharge popup.
 */
async function consumeWelcomeTalk(userId, minutesUsed = 1) {
  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  if (!caller.welcomeTalkClaimed) {
    return {ok: false, message: 'Welcome free talk not claimed yet.'};
  }

  const used = Math.max(0, Number(minutesUsed) || 0);
  const before = Number(caller.welcomeTalkMinutes || 0);
  const after = Math.max(0, before - used);
  caller.welcomeTalkMinutes = after;
  await caller.save();

  if (after <= 0 && before > 0) {
    const notificationService = require('./notification.service');
    notificationService
      .createForCaller({
        callerId: userId,
        type: 'out_of_coins',
        title: 'Out of free minutes',
        body:
          Number(caller.coins || 0) > 0
            ? 'Free talk minutes are over. Calls will use wallet coins.'
            : 'You are out of free minutes and coins. Recharge to keep talking.',
        data: {
          walletCoins: walletTotal(caller),
          welcomeTalkMinutes: after,
        },
        dedupeMinutes: 10,
        pushKey: `welcome-exhausted:${userId}`,
      })
      .catch(() => undefined);
  }

  return {
    ok: true,
    data: {
      welcomeTalkMinutes: after,
      welcomeTalkClaimed: true,
      exhausted: after <= 0,
      minutesUsed: Math.min(used, before),
      walletCoins: walletTotal(caller),
    },
  };
}

async function getRewardsStatus(userId) {
  const caller = await findUserById(userId);
  if (!caller) {
    return null;
  }
  if (caller.rewardCoinsDate && caller.rewardCoinsDate !== todayKey()) {
    if (Number(caller.rewardCoins || 0) > 0) {
      caller.rewardCoins = 0;
      await caller.save();
    }
  }
  return {
    ...buildRewardsSnapshot(caller),
    // Admin-configured free talk minutes granted to new callers (shown in the "minutes exhausted" popup).
    welcomeFreeMinutes: getPlatformNumber('welcomeFreeMinutes'),
  };
}


function verifyRazorpaySignature(orderId, paymentId, signature) {
  const expected = crypto
    .createHmac('sha256', config.razorpayKeySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (signature === expected) {
    return true;
  }

  // Optional local Expo Go bypass — disabled when using real keys (default).
  if (
    config.razorpayAllowTestBypass &&
    (String(signature || '').startsWith('test_') ||
      String(paymentId || '').startsWith('pay_test_'))
  ) {
    return true;
  }

  return false;
}

async function createRechargeOrder(userId, amount) {
  // Coins come from the admin-managed recharge pack for this exact amount.
  const pack = Number.isInteger(amount)
    ? await require('./adminRechargePacks.service').findActivePackByAmount(amount)
    : null;
  if (!pack) {
    return {
      ok: false,
      message: 'This recharge package is not available. Please choose another.',
    };
  }

  const amountPaise = amount * 100;
  const coins = pack.coins;
  const {createRazorpayOrder} = require('./razorpay.service');

  let rzpOrder;
  try {
    rzpOrder = await createRazorpayOrder({
      amountPaise,
      currency: 'INR',
      receipt: `rcg_${String(userId).slice(-6)}_${Date.now()}`.slice(0, 40),
      notes: {
        userId: String(userId),
        purpose: 'recharge',
        coins: String(coins),
      },
    });
  } catch (error) {
    return {
      ok: false,
      message: error.message || 'Failed to create Razorpay order.',
    };
  }

  await Order.create({
    id: rzpOrder.id,
    userId,
    purpose: 'recharge',
    planId: null,
    amount,
    amountPaise,
    coins,
    currency: 'INR',
    status: 'created',
  });

  return {
    ok: true,
    data: {
      orderId: rzpOrder.id,
      amount,
      amountPaise,
      currency: 'INR',
      coins,
      purpose: 'recharge',
      razorpayKeyId: config.razorpayKeyId,
    },
  };
}

async function createVipOrder(userId, planId) {
  const plan = require('./vipPlans.service').getVipPlan(planId);
  if (!plan || plan.status !== 'active') {
    return {ok: false, message: 'This VIP plan is not available. Choose another plan.'};
  }

  const amount = Number(plan.priceInr);
  const amountPaise = amount * 100;
  const {createRazorpayOrder} = require('./razorpay.service');

  let rzpOrder;
  try {
    rzpOrder = await createRazorpayOrder({
      amountPaise,
      currency: 'INR',
      receipt: `vip_${plan.id}_${Date.now()}`.slice(0, 40),
      notes: {
        userId: String(userId),
        purpose: 'vip',
        planId: plan.id,
      },
    });
  } catch (error) {
    return {
      ok: false,
      message: error.message || 'Failed to create Razorpay VIP order.',
    };
  }

  await Order.create({
    id: rzpOrder.id,
    userId,
    purpose: 'vip',
    planId: plan.id,
    amount,
    amountPaise,
    coins: Number(plan.bonusCoins || 0),
    currency: 'INR',
    status: 'created',
  });

  return {
    ok: true,
    data: {
      orderId: rzpOrder.id,
      amount,
      amountPaise,
      currency: 'INR',
      coins: Number(plan.bonusCoins || 0),
      purpose: 'vip',
      planId: plan.id,
      planTitle: plan.title,
      razorpayKeyId: config.razorpayKeyId,
    },
  };
}

async function fulfillVipFromOrder(userId, order) {
  const planId = order.planId;
  const result = await activateVip(userId, planId);
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    data: {
      ...result.data,
      orderId: order.id,
      paymentId: order.razorpayPaymentId,
      purpose: 'vip',
    },
  };
}

async function verifyRechargePayment(userId, payload) {
  const {razorpayOrderId, razorpayPaymentId, razorpaySignature} = payload;
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return {
      ok: false,
      message:
        'razorpayOrderId, razorpayPaymentId and razorpaySignature are required.',
    };
  }

  const order = await Order.findOne({id: razorpayOrderId, userId});
  if (!order) {
    return {ok: false, message: 'Order not found.'};
  }
  if (order.purpose === 'recharge_offer') {
    return require('./rechargeOffer.service').verifyOfferPayment(
      userId,
      order,
      {razorpayPaymentId, razorpaySignature},
      verifyRazorpaySignature,
    );
  }
  if (order.status === 'paid') {
    if (order.purpose === 'vip') {
      const vip = getVipSnapshot(await findUserById(userId));
      return {
        ok: true,
        data: {
          orderId: razorpayOrderId,
          paymentId: razorpayPaymentId,
          purpose: 'vip',
          ...vip,
          message: 'Payment already verified.',
        },
      };
    }
    const callerPaid = await findUserById(userId);
    return {
      ok: true,
      data: {
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        purpose: 'recharge',
        coinsAdded: 0,
        coins: callerPaid?.coins || 0,
        message: 'Payment already verified.',
      },
    };
  }

  if (!verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature)) {
    require('./failureEvent.service').recordServerFailure('payment', 'gateway', {
      refId: razorpayOrderId,
      userId,
      stage: 'signature_mismatch',
      message: 'Invalid payment signature.',
    });
    return {ok: false, message: 'Invalid payment signature.'};
  }

  order.status = 'paid';
  order.razorpayPaymentId = razorpayPaymentId;
  order.razorpaySignature = razorpaySignature;
  order.paidAt = new Date();
  await order.save();

  if (order.purpose === 'vip') {
    return fulfillVipFromOrder(userId, order);
  }

  return fulfillRechargeOrder(userId, order, razorpayOrderId, razorpayPaymentId);
}

async function verifyVipPayment(userId, payload) {
  const result = await verifyRechargePayment(userId, payload);
  if (!result.ok) {
    return result;
  }
  if (result.data?.purpose && result.data.purpose !== 'vip') {
    return {ok: false, message: 'This order is not a VIP purchase.'};
  }
  return result;
}

function derivePresence(receiver, {busyIds, connectedIds} = {}) {
  if (receiver.status !== 'active') {
    return 'offline';
  }
  // Switch OFF → Offline (never Busy). Busy only applies while available.
  const switchOn = receiver.isOnline === true;
  if (!switchOn) {
    return 'offline';
  }
  if (busyIds && busyIds.has(receiver.id)) {
    return 'busy';
  }
  // The receiver's own switch is the truth: online until she turns it off, even when
  // the app is in the background. Logout turns the switch off (receiver.service).
  return 'online';
}

function coinRatesForLevel(level) {
  const rates = require('./callRates.service').getCallRatesByLevel();
  const n = Number(level) || 3;
  const base = n <= 1 ? rates[1] : n === 2 ? rates[2] : rates[3];
  const vips = require('./vipPlans.service');
  // Rate a VIP caller pays on each plan; the app picks the viewer's own plan.
  const vipCoinRates = Object.fromEntries(
    vips.PLAN_IDS.map(planId => [planId, vips.applyVipCoinDiscount(base, planId)]),
  );
  return {
    coinRate: base,
    vipCoinRate: vipCoinRates.weekly,
    vipCoinRates,
  };
}

async function listDiscoverReceivers(callerId) {
  const Caller = require('../models/Caller');
  const {getConnectedReceiverIds} = require('../realtime/io');
  const {getCallerFacingIdentity} = require('./receiver.service');
  const {scoreOf} = require('./leaderboard.service');

  /** Free 5‑min window: only top leaderboard rankers (same score as receiver rank). */
  const FREE_TOP_LIMIT = 100;
  const caller = callerId
    ? await Caller.findOne({id: callerId})
        .select('welcomeTalkClaimed welcomeTalkMinutes')
        .lean()
    : null;
  const freeTalkActive =
    !caller ||
    !Boolean(caller.welcomeTalkClaimed) ||
    Number(caller.welcomeTalkMinutes || 0) > 0;

  const selectFields =
    'id name age gender level status bio languages photos proxyProfile earnings totalCalls totalHours followers profileViews isOnline updatedAt activatedAt onlineMinutes peakOnlineMinutes answeredCalls missedCalls';

  let receivers = await Receiver.find({status: 'active'})
    .select(selectFields)
    .lean();

  if (freeTalkActive) {
    receivers = receivers
      .map(receiver => ({receiver, score: scoreOf(receiver)}))
      .sort((a, b) => {
        const scoreDiff = b.score - a.score;
        if (scoreDiff !== 0) return scoreDiff;
        const callsDiff =
          (Number(b.receiver.totalCalls) || 0) -
          (Number(a.receiver.totalCalls) || 0);
        if (callsDiff !== 0) return callsDiff;
        return String(a.receiver.id).localeCompare(String(b.receiver.id));
      })
      .slice(0, FREE_TOP_LIMIT)
      .map(row => row.receiver);
  } else {
    receivers = receivers.sort((a, b) => {
      const aAt = new Date(a.activatedAt || a.updatedAt || 0).getTime();
      const bAt = new Date(b.activatedAt || b.updatedAt || 0).getTime();
      return bAt - aAt;
    });
  }

  const receiverIds = receivers.map(r => r.id);

  const callService = require('./call.service');
  const [followingIds, busyIds, connectedIds] = await Promise.all([
    (async () => {
      const followService = require('./follow.service');
      return followService.getFollowingReceiverIds(callerId, receiverIds);
    })(),
    callService.getBusyReceiverIds(receiverIds),
    Promise.resolve(getConnectedReceiverIds()),
  ]);

  const mapped = await Promise.all(
    receivers.map(receiver =>
      buildDiscoverItem(receiver, {followingIds, busyIds, connectedIds}),
    ),
  );

  return sortByPresenceThenOnboarding(mapped.filter(item => item.imageUrl));
}

/** Online first, then busy, then offline. */
const PRESENCE_ORDER = {online: 0, busy: 1, offline: 2};

/**
 * Within each presence group, earlier onboarding (activation) comes first.
 * Receivers without an activation date go last in their group.
 */
function sortByPresenceThenOnboarding(items) {
  const onboardedMs = item =>
    item.onboardedAt ? new Date(item.onboardedAt).getTime() : Number.POSITIVE_INFINITY;
  return [...items].sort((a, b) => {
    const rankDiff = (PRESENCE_ORDER[a.status] ?? 2) - (PRESENCE_ORDER[b.status] ?? 2);
    if (rankDiff !== 0) return rankDiff;
    return onboardedMs(a) - onboardedMs(b);
  });
}

/** One discover-card item for a receiver. Shared by the discover list and the push profile card. */
async function buildDiscoverItem(receiver, {followingIds, busyIds, connectedIds}) {
  const {getCallerFacingIdentity} = require('./receiver.service');
  const identity = await getCallerFacingIdentity(receiver);
  const rates = coinRatesForLevel(receiver.level);
  const languages = Array.isArray(receiver.languages) ? receiver.languages : [];
  return {
    id: receiver.id,
    name: identity.name,
    age: receiver.age,
    location: languages[0] || 'India',
    imageUrl: identity.imageUrl || '',
    images: identity.photos,
    videoUrl: identity.videoUrl || '',
    videoThumb: identity.videoThumb || '',
    status: derivePresence(receiver, {busyIds, connectedIds}),
    onboardedAt: receiver.activatedAt ? new Date(receiver.activatedAt).toISOString() : null,
    isVip: Number(receiver.level) >= 3,
    isVerified: true,
    languages,
    bio: identity.bio || '',
    level: receiver.level,
    followers: Math.max(0, Number(receiver.followers) || 0),
    profileViews: Math.max(0, Number(receiver.profileViews) || 0),
    isFollowing: followingIds.has(receiver.id),
    ...rates,
  };
}

const DISCOVER_SELECT_FIELDS =
  'id name age gender level status bio languages photos proxyProfile earnings totalCalls totalHours followers profileViews isOnline updatedAt activatedAt onlineMinutes peakOnlineMinutes answeredCalls missedCalls';

/** Discover-card item for one active receiver, or null when it is not discoverable. */
async function getDiscoverReceiverCard(callerId, receiverId) {
  const receiver = await Receiver.findOne({id: receiverId, status: 'active'})
    .select(DISCOVER_SELECT_FIELDS)
    .lean();
  if (!receiver) return null;
  const callService = require('./call.service');
  const followService = require('./follow.service');
  const {getConnectedReceiverIds} = require('../realtime/io');
  const [followingIds, busyIds] = await Promise.all([
    followService.getFollowingReceiverIds(callerId, [receiverId]),
    callService.getBusyReceiverIds([receiverId]),
  ]);
  const item = await buildDiscoverItem(receiver, {
    followingIds,
    busyIds,
    connectedIds: getConnectedReceiverIds(),
  });
  return item.imageUrl ? item : null;
}

module.exports = {
  handleRechargeCaptured,
  publicUser,
  findUserByEmail,
  findUserById,
  saveOtp,
  verifyStoredOtp,
  createPendingUser,
  verifyUserSignup,
  validateLogin,
  quickLogin,
  setPassword,
  updatePassword,
  editProfile,
  claimWelcomeTalk,
  consumeWelcomeTalk,
  getRewardsStatus,
  createRechargeOrder,
  createVipOrder,
  verifyRechargePayment,
  verifyVipPayment,
  getVipStatus,
  activateVip,
  listDiscoverReceivers,
  getDiscoverReceiverCard,
  recordTalkTimeAndUnlockMilestones,
  getMilestonesStatus,
  claimTalkMilestone,
};

/**
 * Credits a recharge order exactly once. The claim on fulfilledAt stops a webhook and a
 * client verify from both crediting the same order.
 */
async function fulfillRechargeOrder(userId, order, razorpayOrderId, razorpayPaymentId) {
  const claim = await Order.updateOne(
    {id: order.id, fulfilledAt: null},
    {$set: {fulfilledAt: new Date()}},
  );
  if (!claim.modifiedCount) {
    const current = await findUserById(userId);
    return {
      ok: true,
      data: {
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        purpose: 'recharge',
        coinsAdded: 0,
        coins: walletTotal(current || {}),
        message: 'Payment already verified.',
      },
    };
  }
  const caller = await findUserById(userId);
  if (!caller) {
    return {ok: false, message: 'Caller not found.'};
  }

  // Subscribers get a bonus on every recharge (plan % of the recharged coins).
  const subscribed = Boolean(
    caller.vipExpiresAt && new Date(caller.vipExpiresAt).getTime() > Date.now(),
  );
  const bonusPct = subscribed
    ? require('./vipPlans.service').getVipRechargeBonusPercent(caller.vipPlan)
    : 0;
  const bonusCoins = Math.floor((Number(order.coins) || 0) * bonusPct / 100);
  order.bonusCoins = bonusCoins;
  await order.save();

  const totalCoinsAdded = Number(order.coins || 0) + bonusCoins;
  caller.coins = (caller.coins || 0) + totalCoinsAdded;
  const levelBefore = getCallerLevelFromLifetime(caller.lifetimeRechargedCoins).level;
  caller.lifetimeRechargedCoins =
    Math.max(0, Number(caller.lifetimeRechargedCoins || 0)) +
    Math.max(0, Number(order.coins || 0));
  await caller.save();

  // Tell the caller when this recharge moves them up a level (highest level if it jumped several).
  const levelAfter = getCallerLevelFromLifetime(caller.lifetimeRechargedCoins).level;
  if (levelAfter > levelBefore) {
    require('./notification.service')
      .createForCaller({
        callerId: userId,
        type: 'level_up',
        title: `Level ${levelAfter} unlocked!`,
        body: `Congratulations — you reached Level ${levelAfter}. Keep recharging to go higher.`,
        data: {level: levelAfter},
      })
      .catch(() => undefined);
  }

  // Recharge reward campaigns: enroll when this successful recharge qualifies.
  // Never blocks the payment response.
  try {
    await require('./rewardCampaign.service').onQualifyingRecharge({
      callerId: userId,
      amountInr: Number(order.amount || 0),
      orderId: razorpayOrderId,
    });
  } catch (err) {
    console.error('[campaign.enroll]', err.message || err);
  }

  const notificationService = require('./notification.service');
  notificationService
    .createForCaller({
      callerId: userId,
      type: 'recharge_success',
      title: 'Recharge successful',
      body: bonusCoins > 0
        ? `${order.coins.toLocaleString('en-IN')} coins + ${bonusCoins.toLocaleString('en-IN')} subscriber bonus added to your wallet.`
        : `${order.coins.toLocaleString('en-IN')} coins added to your wallet.`,
      data: {
        orderId: razorpayOrderId,
        coinsAdded: totalCoinsAdded,
        coins: walletTotal(caller),
        level: getCallerLevelSnapshot(caller).level,
      },
      pushKey: `order:${razorpayOrderId}`,
    })
    .catch(() => undefined);

  const levelSnap = getCallerLevelSnapshot(caller);
  return {
    ok: true,
    data: {
      orderId: razorpayOrderId,
      paymentId: razorpayPaymentId,
      purpose: 'recharge',
      coinsAdded: totalCoinsAdded,
      baseCoinsAdded: Number(order.coins || 0),
      bonusCoinsAdded: bonusCoins,
      coins: walletTotal(caller),
      level: levelSnap.level,
      levelProgress: levelSnap.levelProgress,
      coinsToNextLevel: levelSnap.coinsToNext,
      lifetimeRechargedCoins: levelSnap.lifetimeRechargedCoins,
      message: 'Payment verified successfully',
    },
  };
}


/** Razorpay payment.captured for a recharge order: marks it paid and credits it (idempotent). */
async function handleRechargeCaptured({razorpayOrderId, razorpayPaymentId}) {
  const order = await Order.findOne({id: razorpayOrderId});
  if (!order || order.purpose !== 'recharge') {
    return {ok: true, skipped: true};
  }
  // Already paid: a client verify (or an older payment) owns the credit; never credit twice.
  if (order.status === 'paid') {
    return {ok: true, skipped: true};
  }
  order.status = 'paid';
  order.razorpayPaymentId = razorpayPaymentId;
  order.paidAt = new Date();
  await order.save();
  return fulfillRechargeOrder(order.userId, order, razorpayOrderId, razorpayPaymentId);
}
