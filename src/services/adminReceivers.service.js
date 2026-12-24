const Receiver = require('../models/Receiver');
const Agent = require('../models/Agent');
const Withdrawal = require('../models/Withdrawal');
const EarningLedger = require('../models/EarningLedger');
const Call = require('../models/Call');
const storageService = require('./storage.service');

/**
 * Records the admin's current decision on the receiver for the onboarding/status
 * page. Only one status is shown at a time, so the newest decision replaces the
 * previous one (a new warning replaces an old rejection, and so on).
 */
function addAdminNotice(receiver, type, message = '') {
  receiver.adminNotices = [
    {type, message: String(message || '').trim().slice(0, 500), createdAt: new Date()},
  ];
}

/** Push to the receiver's devices; a delivery failure must not fail the admin action. */
async function notifyReceiverSafely(receiverId, action, reason = '') {
  try {
    await require('./notification.service').notifyReceiverAdminAction({
      receiverId,
      action,
      reason,
    });
  } catch (err) {
    console.error('[admin.receiver.notify]', err.message || err);
  }
}

const {agentShareRate} = require('./callSplit.service');
const {grossByReceiver, grossTotal, monthlyGrossTrend} = require('./revenue.service');
const coinValue = require('./coinValue.service');

function formatDateLabel(date) {
  if (!date) return '';
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function formatRelative(date) {
  if (!date) return '—';
  const ms = Date.now() - new Date(date).getTime();
  if (ms < 0) return 'Just now';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks} week${weeks === 1 ? '' : 's'} ago`;
  return formatDateLabel(date);
}

function formatInrCompact(value) {
  const n = Number(value) || 0;
  if (n >= 10000000) return `₹ ${(n / 10000000).toFixed(1)}Cr`;
  if (n >= 100000) return `₹ ${(n / 100000).toFixed(1)}L`;
  if (n >= 1000) return `₹ ${(n / 1000).toFixed(1)}K`;
  return `₹ ${n.toLocaleString('en-IN')}`;
}

function genderLabel(gender) {
  if (!gender) return '';
  return gender.charAt(0).toUpperCase() + gender.slice(1);
}

/**
 * Admin display stage:
 *   draft → 'draft'; pending_onboarding / pending_review → 'pending';
 *   active → 'active'; inactive → 'suspended';
 *   rejected → 'blocked' (admin block) or 'rejected' (KYC rejection).
 */
function receiverStage(receiver) {
  if (receiver?.deletedAt) return 'deleted';
  const s = receiver?.status;
  if (s === 'draft') return 'draft';
  if (s === 'pending_onboarding' || s === 'pending_review' || s === 'agent_approved') return 'pending';
  if (s === 'active') return 'active';
  if (s === 'inactive') return 'suspended';
  if (s === 'rejected') return receiver.blockedAt ? 'blocked' : 'rejected';
  return 'pending';
}

function mapUiStatus(status) {
  if (status === 'active') return 'active';
  if (status === 'rejected') return 'blocked';
  return 'inactive';
}

function mapReviewStatus(status) {
  if (status === 'active') return 'approved';
  if (status === 'rejected') return 'rejected';
  if (status === 'pending_review') return 'pending';
  return 'incomplete';
}

function receiverCode(receiver) {
  const raw = String(receiver.id || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-4)
    .toUpperCase();
  // Prefer readable sample IDs like RCV-SAMPLE1 → #RV01 style when possible
  if (String(receiver.id || '').startsWith('RCV-')) {
    const tail = String(receiver.id).replace(/[^0-9]/g, '').slice(-2);
    return `#RV${tail.padStart(2, '0') || '00'}`;
  }
  return `#RV${raw || '0000'}`;
}

/**
 * Presence uses the online switch — not a soft updatedAt heuristic.
 */
function derivePresence(receiver) {
  if (receiver.status !== 'active') return 'offline';
  return receiver.isOnline === true ? 'online' : 'offline';
}

function moneyFromEarnings(earnings, grossRevenue = 0) {
  const e = Number(earnings) || 0;
  return {
    earnings: e,
    revenue: Math.round(grossRevenue),
    coinsEarned: coinValue.inrToCoins(e),
    agentCommission: Math.round(e * agentShareRate()),
  };
}

async function loadAgentsMap(agentIds) {
  const unique = [...new Set(agentIds.filter(Boolean))];
  if (!unique.length) return new Map();
  const agents = await Agent.find({id: {$in: unique}})
    .select('id name agentCode')
    .lean();
  return new Map(agents.map(a => [a.id, a]));
}

/** Talk time as "41 sec", "4 min 5 sec", or "2 hr 3 min". */
function formatTalkTime(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (s < 60) return `${s} sec`;
  const m = Math.floor(s / 60);
  const remSec = s % 60;
  if (m < 60) return `${m} min ${remSec} sec`;
  const h = Math.floor(m / 60);
  return `${h} hr ${m % 60} min`;
}

/** Total completed call seconds per receiver. */
async function talkSecondsByReceiver(receiverIds) {
  const rows = await Call.aggregate([
    {$match: {receiverId: {$in: receiverIds}, status: 'ended'}},
    {$group: {_id: '$receiverId', seconds: {$sum: {$ifNull: ['$durationSeconds', 0]}}}},
  ]);
  return new Map(rows.map(r => [r._id, Number(r.seconds) || 0]));
}

/**
 * Calls that actually connected, per receiver. Counted from the Call collection
 * (not Receiver.totalCalls, which is only bumped on a normal hang-up, so calls
 * that ended on insufficient coins or a stale timeout were missing).
 */
async function connectedCallsByReceiver(receiverIds) {
  const rows = await Call.aggregate([
    {$match: {receiverId: {$in: receiverIds}, connectedAt: {$ne: null}}},
    {$group: {_id: '$receiverId', calls: {$sum: 1}}},
  ]);
  return new Map(rows.map(r => [r._id, Number(r.calls) || 0]));
}

/**
 * Rupees earned per receiver from gifts and chat (earnings ledger sources).
 * Calls are the remainder of the total, so the three always add up.
 */
async function giftAndChatInrByReceiver(receiverIds) {
  const rows = await EarningLedger.aggregate([
    {$match: {receiverId: {$in: receiverIds}, source: {$in: ['gift', 'chat']}}},
    {
      $group: {
        _id: {receiverId: '$receiverId', source: '$source'},
        total: {$sum: '$amountInr'},
      },
    },
  ]);
  const map = new Map();
  for (const row of rows) {
    const entry = map.get(row._id.receiverId) || {gift: 0, chat: 0};
    entry[row._id.source] = Number(row.total) || 0;
    map.set(row._id.receiverId, entry);
  }
  return map;
}

/** Adds coins from calls, gifts and chat (sum equals coinsEarned). */
function withSourceBreakdown(item, sourceInr) {
  const gift = sourceInr?.gift || 0;
  const chat = sourceInr?.chat || 0;
  const giftCoinsEarned = coinValue.inrToCoins(gift);
  const chatCoinsEarned = coinValue.inrToCoins(chat);
  return {
    ...item,
    giftCoinsEarned,
    chatCoinsEarned,
    callCoinsEarned: Math.max(0, item.coinsEarned - giftCoinsEarned - chatCoinsEarned),
  };
}

function toListItem(receiver, agent, rank, topPerformer, grossRevenue = 0) {
  const money = moneyFromEarnings(receiver.earnings, grossRevenue);
  const agentCode = agent?.agentCode
    ? agent.agentCode.startsWith('#')
      ? agent.agentCode
      : `#${agent.agentCode}`
    : '';

  let engagementMinutesToday = 0;
  let idealProfile = false;
  try {
    const routing = require('./receiverRouting.service');
    engagementMinutesToday = routing.effectiveEngagementMinutes(receiver);
    idealProfile = routing.isIdealProfile(receiver);
  } catch {
    /* optional */
  }

  return {
    id: receiver.id,
    code: receiverCode(receiver),
    name: receiver.name || '',
    phone: receiver.phone || '',
    email: receiver.loginEmail || '',
    location: '', // not on schema — placeholder
    gender: genderLabel(receiver.gender),
    languages: Array.isArray(receiver.languages) ? receiver.languages : [],
    joinedAt: formatDateLabel(receiver.createdAt),
    agentName: agent?.name || '—',
    agentCode,
    agentId: receiver.agentId || '',
    agentCommission: money.agentCommission,
    calls: receiver.connectedCalls ?? receiver.totalCalls ?? 0,
    coinsEarned: money.coinsEarned,
    revenue: money.revenue,
    earnings: money.earnings,
    rank,
    status: mapUiStatus(receiver.status),
    statusKey: receiver.status,
    stage: receiverStage(receiver),
    presence: derivePresence(receiver),
    topPerformer: Boolean(topPerformer),
    level: Number(receiver.level) || 1,
    idealProfile,
    engagementMinutesToday,
    createdAt: receiver.createdAt,
    updatedAt: receiver.updatedAt,
  };
}

async function listReceivers({
  q = '',
  tab = 'all',
  page = 1,
  limit = 10,
  dateFrom,
  dateTo,
} = {}) {
  const filter = {};

  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }

  // "Suspended" tab: admin-suspended, plus admin-blocked (rejected + blockedAt).
  // "blocked" is kept as an alias for older clients.
  if (tab === 'suspended' || tab === 'blocked') {
    filter.$and = [
      ...(filter.$and || []),
      {$or: [{status: 'inactive'}, {status: 'rejected', blockedAt: {$ne: null}}]},
    ];
  }

  const query = String(q || '').trim();
  if (query) {
    const rx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      {name: rx},
      {loginEmail: rx},
      {id: rx},
      {agentId: rx},
    ];
  }

  const all = await Receiver.find(filter).sort({earnings: -1, createdAt: -1}).lean();
  const grossMap = await grossByReceiver({receiverIds: all.map(r => r.id)});
  const callsMap = await connectedCallsByReceiver(all.map(r => r.id));
  for (const r of all) {
    r.connectedCalls = callsMap.get(r.id) || 0;
  }
  const agentsMap = await loadAgentsMap(all.map(r => r.agentId));

  const earningsCutoff =
    all[Math.max(0, Math.ceil(all.length * 0.25) - 1)]?.earnings || 0;

  let items = all.map((receiver, index) => {
    const topPerformer =
      (receiver.earnings || 0) > 0 &&
      (receiver.earnings || 0) >= earningsCutoff;
    return toListItem(
      receiver,
      agentsMap.get(receiver.agentId),
      index + 1,
      topPerformer,
      grossMap.get(receiver.id) || 0,
    );
  });

  const sourceMap = await giftAndChatInrByReceiver(all.map(r => r.id));
  items = items.map(item => withSourceBreakdown(item, sourceMap.get(item.id)));
  const talkMap = await talkSecondsByReceiver(all.map(r => r.id));
  items = items.map(item => {
    const talkSeconds = talkMap.get(item.id) || 0;
    return {...item, talkSeconds, talkTimeLabel: formatTalkTime(talkSeconds)};
  });

  if (tab === 'online') {
    items = items.filter(item => item.presence === 'online');
  } else if (tab === 'offline') {
    items = items.filter(item => item.presence === 'offline');
  } else if (tab === 'top') {
    items = items.filter(item => item.topPerformer);
  } else if (tab === 'ideal') {
    items = items.filter(
      item => item.idealProfile && item.statusKey === 'active',
    );
  }

  // Re-rank after tab filter for display consistency
  items = items.map((item, index) => ({...item, rank: index + 1}));

  const total = items.length;
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 10));
  const start = (pageNum - 1) * pageSize;
  const pageItems = items.slice(start, start + pageSize);

  return {
    receivers: pageItems,
    pagination: {
      page: pageNum,
      limit: pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

async function getReceiverStats() {
  const [totalReceivers, suspended, active, earningsAgg] = await Promise.all([
    Receiver.countDocuments(),
    Receiver.countDocuments({
      $or: [{status: 'inactive'}, {status: 'rejected', blockedAt: {$ne: null}}],
    }),
    Receiver.find({status: 'active'}).select('id updatedAt earnings').lean(),
    Receiver.aggregate([
      {
        $group: {
          _id: null,
          totalEarnings: {$sum: {$ifNull: ['$earnings', 0]}},
        },
      },
    ]),
  ]);

  const onlineNow = active.filter(r => derivePresence(r) === 'online').length;
  const offline = Math.max(0, totalReceivers - onlineNow);
  const totalEarnings = earningsAgg[0]?.totalEarnings || 0;
  const totalRevenue = Math.round(await grossTotal());
  const withdrawalAgg = await Withdrawal.aggregate([
    {$match: {status: {$in: ['paid', 'pending_review', 'approved', 'otp_pending']}}},
    {$group: {
      _id: null,
      paid: {$sum: {$cond: [{$eq: ['$status', 'paid']}, {$ifNull: ['$amountInr', 0]}, 0]}},
      pending: {$sum: {$cond: [{$ne: ['$status', 'paid']}, {$ifNull: ['$amountInr', 0]}, 0]}},
    }},
  ]);
  const earningsPaid = Math.round(Number(withdrawalAgg[0]?.paid) || 0);
  const pendingWd = Math.round(Number(withdrawalAgg[0]?.pending) || 0);

  return {
    totalReceivers,
    onlineNow,
    offline,
    suspended,
    blocked: suspended,
    totalRevenue,
    totalEarnings,
    earningsPaid,
    pendingWd,
    totalRevenueLabel: formatInrCompact(totalRevenue),
    earningsPaidLabel: formatInrCompact(earningsPaid),
    pendingWdLabel: formatInrCompact(pendingWd),
  };
}

async function buildKycPayload(receiver) {
  const kyc = receiver.kyc || {};
  const bank = receiver.bank || {};
  const rawPhotos = Array.isArray(receiver.photos) ? receiver.photos : [];
  const photos = await storageService.mapAccessUrls(rawPhotos);
  const rawDocs = Array.isArray(kyc.documents) ? kyc.documents : [];
  const documents = await Promise.all(
    rawDocs.map(async raw => {
      const doc = typeof raw?.toObject === 'function' ? raw.toObject() : raw;
      return {
        id: doc.id,
        title: doc.title,
        sizeLabel: doc.sizeLabel || '',
        url: await storageService.toAccessUrl(doc.url || ''),
        thumbnail: await storageService.toAccessUrl(
          doc.thumbnail || doc.url || '',
        ),
      };
    }),
  );

  return {
    receiverId: receiver.id,
    submitted: receiver.submittedAt
      ? formatRelative(receiver.submittedAt)
      : formatRelative(receiver.createdAt),
    reviewStatus: mapReviewStatus(receiver.status),
    age: receiver.age || 0,
    level: receiver.level || 1,
    bio: receiver.bio || '',
    photos,
    bank: {
      holderName: bank.holderName || receiver.name || '',
      accountNumber: bank.accountNumber || '',
      ifsc: bank.ifsc || '',
      upiId: bank.upiId || '',
    },
    documents,
    videoThumb: await storageService.toAccessUrl(
      kyc.videoThumb || rawPhotos[0] || '',
    ),
    videoUrl: await storageService.toAccessUrl(kyc.videoUrl || ''),
  };
}

function mapWithdrawalUiStatus(status) {
  if (status === 'paid') return 'paid';
  if (status === 'failed' || status === 'cancelled') return 'failed';
  return 'pending';
}

async function listReceiverWithdrawals(receiverId, {limit = 20} = {}) {
  const rows = await Withdrawal.find({receiverId})
    .sort({createdAt: -1})
    .limit(Math.min(50, Math.max(1, Number(limit) || 20)))
    .lean();

  return rows.map(row => ({
    id: row.id,
    date: formatDateLabel(row.createdAt),
    amount: Number(row.amountInr) || 0,
    status: mapWithdrawalUiStatus(row.status),
    settlement: row.utr
      ? `UTR ${row.utr}`
      : row.status === 'paid'
        ? 'Settled'
        : row.status === 'pending_review'
          ? 'Under review'
          : row.status === 'otp_pending'
            ? 'OTP pending'
            : row.failureReason || '—',
  }));
}

async function getReceiverDetail(id) {
  const receiver = await Receiver.findOne({id}).lean();
  if (!receiver) return {ok: false, message: 'Receiver not found.'};

  const ranked = await Receiver.find({})
    .select('id earnings')
    .sort({earnings: -1})
    .lean();
  const rank = Math.max(1, ranked.findIndex(r => r.id === receiver.id) + 1);
  const earningsCutoff =
    ranked[Math.max(0, Math.ceil(ranked.length * 0.25) - 1)]?.earnings || 0;
  const topPerformer =
    (receiver.earnings || 0) > 0 &&
    (receiver.earnings || 0) >= earningsCutoff;

  const agentsMap = await loadAgentsMap([receiver.agentId]);
  const agent = agentsMap.get(receiver.agentId);
  receiver.connectedCalls =
    (await connectedCallsByReceiver([receiver.id])).get(receiver.id) || 0;
  const grossRevenue = (await grossByReceiver({receiverIds: [receiver.id]})).get(receiver.id) || 0;
  const sourceMap = await giftAndChatInrByReceiver([receiver.id]);
  const listItem = withSourceBreakdown(
    toListItem(receiver, agent, rank, topPerformer, grossRevenue),
    sourceMap.get(receiver.id),
  );
  const money = moneyFromEarnings(receiver.earnings, grossRevenue);

  const [withdrawals, paidAgg] = await Promise.all([
    listReceiverWithdrawals(receiver.id, {limit: 20}),
    Withdrawal.aggregate([
      {
        $match: {
          receiverId: receiver.id,
          status: 'paid',
        },
      },
      {$group: {_id: null, total: {$sum: {$ifNull: ['$amountInr', 0]}}}},
    ]),
  ]);

  const withdrawnAmount = Number(paidAgg?.[0]?.total) || 0;
  const availableBalance =
    typeof receiver.walletBalance === 'number'
      ? Number(receiver.walletBalance) || 0
      : Math.max(0, Math.round(money.earnings - withdrawnAmount));

  const revenueTrend = await monthlyGrossTrend({receiverIds: [receiver.id], months: 6});

  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const [callsThisMonth, completedThisMonth, missedThisMonth] = await Promise.all([
    Call.countDocuments({receiverId: receiver.id, createdAt: {$gte: monthStart}}),
    Call.countDocuments({receiverId: receiver.id, status: 'ended', createdAt: {$gte: monthStart}}),
    Call.countDocuments({receiverId: receiver.id, status: 'missed', createdAt: {$gte: monthStart}}),
  ]);

  const kyc = await buildKycPayload(receiver);
  const onlineHours = Number((Number(receiver.totalHours) || 0).toFixed(2));

  return {
    ok: true,
    receiver: {
      ...listItem,
      age: receiver.age || 0,
      level: receiver.level || 1,
      bio: receiver.bio || '',
      availableBalance,
      withdrawnAmount,
      performance: {
        callsThisMonth,
        completed: completedThisMonth,
        missed: missedThisMonth,
        onlineHours,
      },
      revenueTrend,
      withdrawals,
      compliance: {
        warnings: 0,
        violations: 0,
        aiFlags: 0,
        contactReports: 0,
      },
      kyc,
    },
  };
}

async function updateReceiverProfile(id, payload = {}) {
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.'};

  if (payload.name !== undefined) {
    const name = String(payload.name || '').trim();
    if (!name) return {ok: false, message: 'Name is required.'};
    receiver.name = name;
  }

  if (payload.email !== undefined || payload.loginEmail !== undefined) {
    const email = String(payload.email || payload.loginEmail || '')
      .trim()
      .toLowerCase();
    receiver.loginEmail = email;
  }

  if (payload.age !== undefined) {
    const age = Number(payload.age);
    if (!Number.isFinite(age) || age < 18 || age > 80) {
      return {ok: false, message: 'Age must be between 18 and 80.'};
    }
    receiver.age = age;
  }

  if (payload.gender !== undefined) {
    const gender = String(payload.gender || '').toLowerCase();
    if (!['male', 'female', 'other'].includes(gender)) {
      return {ok: false, message: 'Invalid gender.'};
    }
    receiver.gender = gender;
  }

  if (payload.level !== undefined) {
    const level = Number(payload.level);
    if (![1, 2, 3].includes(level)) {
      return {ok: false, message: 'Level must be 1, 2, or 3.'};
    }
    receiver.level = level;
  }

  if (payload.bio !== undefined) {
    receiver.bio = String(payload.bio || '').trim();
  }

  if (payload.languages !== undefined) {
    const langs = Array.isArray(payload.languages)
      ? payload.languages
      : String(payload.languages || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
    receiver.languages = langs;
  }

  await receiver.save();
  return getReceiverDetail(receiver.id);
}

async function assignReceiverAgent(id, agentId) {
  const nextAgentId = String(agentId || '').trim();
  if (!nextAgentId) return {ok: false, message: 'Agent is required.'};

  const [receiver, agent] = await Promise.all([
    Receiver.findOne({id}),
    Agent.findOne({id: nextAgentId}),
  ]);
  if (!receiver) return {ok: false, message: 'Receiver not found.'};
  if (!agent) return {ok: false, message: 'Agent not found.'};
  if (agent.isActive === false) {
    return {ok: false, message: 'Only active agents can be assigned.'};
  }

  receiver.agentId = agent.id;
  await receiver.save();
  return getReceiverDetail(receiver.id);
}

async function updateReceiverStatus(id, action, reasonText = '') {
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.'};

  const note = String(reasonText || '').trim();

  if (action === 'block') {
    receiver.status = 'rejected';
    receiver.rejectionReason =
      note || receiver.rejectionReason || 'Blocked by admin';
    receiver.blockedAt = new Date();
    receiver.isOnline = false;
  } else if (action === 'suspend') {
    receiver.status = 'inactive';
    receiver.isOnline = false;
    if (note) {
      receiver.rejectionReason = note;
    }
  } else if (action === 'activate') {
    receiver.status = 'active';
    receiver.activatedAt = receiver.activatedAt || new Date();
    receiver.rejectionReason = '';
    receiver.blockedAt = null;
  } else if (action === 'warn') {
    // Soft warning — status unchanged; the message goes to the receiver
    // app as a notification. Not stored in rejectionReason (that field
    // explains a rejection/block and must not be overwritten).
    if (!note) return {ok: false, message: 'Warning message is required.'};
    if (note.length > 500) {
      return {ok: false, message: 'Warning message must be 500 characters or fewer.'};
    }
  } else if (action === 'delete') {
    // Soft delete: keep the record, mark deletedAt, stop sign-in and going online.
    if (!receiver.deletedAt) receiver.deletedAt = new Date();
    receiver.status = 'inactive';
    receiver.isOnline = false;
  } else {
    return {ok: false, message: 'Invalid action.'};
  }

  if (action === 'block' || action === 'suspend' || action === 'delete') {
    await require('./receiverOnlineSession.service').trackOffline(receiver.id);
  }

  if (action !== 'delete') {
    addAdminNotice(
      receiver,
      action === 'warn' ? 'warning' : action,
      action === 'warn' ? note : receiver.rejectionReason || note,
    );
  }
  await receiver.save();

  try {
    const notificationService = require('./notification.service');
    if (
      action === 'block' ||
      action === 'suspend' ||
      action === 'activate' ||
      action === 'warn'
    ) {
      await notificationService.notifyReceiverAdminAction({
        receiverId: receiver.id,
        action,
        reason:
          action === 'warn'
            ? note
            : String(receiver.rejectionReason || note || ''),
      });
    }
  } catch (err) {
    console.error('[admin.receiver.notify]', err.message || err);
  }

  if (action === 'block' || action === 'suspend' || action === 'delete') {
    // Tell the app now, with the reason, so it signs out to the login page without waiting for a request.
    const receiverId = receiver.id;
    const message = require('../utils/receiverAccess').receiverLockoutMessage(receiver);
    try {
      require('../realtime/io').getIo()?.in(`receiver:${receiverId}`).emit('account:ended', {message});
    } catch (err) {
      console.error('[admin.receiver.ended]', err.message || err);
    }
    // Then end live sessions. Delayed a little so the event is delivered first.
    setTimeout(() => {
      try {
        require('../realtime/io').getIo()?.in(`receiver:${receiverId}`).disconnectSockets(true);
      } catch (err) {
        console.error('[admin.receiver.disconnect]', err.message || err);
      }
    }, 3000).unref();
  }

  return getReceiverDetail(receiver.id);
}

function publicPendingRow(receiver) {
  const photos = Array.isArray(receiver.photos) ? receiver.photos : [];
  return {
    id: receiver.id,
    name: receiver.name,
    photoCount: photos.length,
    submittedAgo: receiver.submittedAt
      ? formatRelative(receiver.submittedAt)
      : formatRelative(receiver.updatedAt),
    level: receiver.level || 1,
    agentId: receiver.agentId || '',
  };
}

async function listPendingReceivers() {
  // Admin queue: only receivers the agent has already approved.
  const receivers = await Receiver.find({status: 'agent_approved'})
    .sort({submittedAt: -1, updatedAt: -1})
    .lean();

  const agentsMap = await loadAgentsMap(receivers.map(r => r.agentId));
  return receivers.map(receiver => {
    const agent = agentsMap.get(receiver.agentId);
    return {
      ...publicPendingRow(receiver),
      agentName: agent?.name || '—',
      agentCode: agent?.agentCode
        ? agent.agentCode.startsWith('#')
          ? agent.agentCode
          : `#${agent.agentCode}`
        : '',
    };
  });
}

async function approveReceiver(id) {
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.', status: 404};
  if (receiver.status === 'active') {
    return getReceiverDetail(receiver.id);
  }
  // Admin can only approve after the agent has approved (and set the level).
  // A suspended account (inactive) can still be reactivated by admin.
  const wasSuspended = receiver.status === 'inactive';
  if (!['agent_approved', 'inactive'].includes(receiver.status)) {
    return {
      ok: false,
      message: 'Waiting for agent approval first.',
      status: 400,
    };
  }
  receiver.status = 'active';
  receiver.activatedAt = new Date();
  receiver.rejectionReason = '';
  receiver.blockedAt = null;
  addAdminNotice(receiver, 'approved', 'Your profile has been approved.');
  await receiver.save();
  await notifyReceiverSafely(receiver.id, wasSuspended ? 'activate' : 'approve');
  if (!wasSuspended) {
    // Approval email to the receiver's login email. Never blocks or fails the approval.
    require('./email.service')
      .sendReceiverApprovedEmail({to: receiver.loginEmail, name: receiver.name})
      .catch(err => console.error('[admin.receiver.approvalEmail]', err?.message || err));
  }
  return getReceiverDetail(receiver.id);
}

async function rejectReceiver(id, reason) {
  if (!reason || !String(reason).trim()) {
    return {ok: false, message: 'Rejection reason is required.', status: 400};
  }
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.', status: 404};
  if (receiver.status === 'rejected') {
    return getReceiverDetail(receiver.id);
  }
  receiver.status = 'rejected';
  receiver.rejectionReason = String(reason).trim();
  receiver.blockedAt = null; // KYC rejection, not a block
  addAdminNotice(receiver, 'rejected', receiver.rejectionReason);
  await receiver.save();
  await notifyReceiverSafely(receiver.id, 'reject', receiver.rejectionReason);
  return getReceiverDetail(receiver.id);
}

async function requestChanges(id, note) {
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.', status: 404};
  if (receiver.status !== 'pending_review') {
    return {
      ok: false,
      message: 'Only receivers pending review can be sent back.',
      status: 400,
    };
  }
  receiver.status = 'pending_onboarding';
  receiver.rejectionReason = note
    ? String(note).trim()
    : 'Changes requested by admin';
  addAdminNotice(receiver, 'changes_requested', receiver.rejectionReason);
  await receiver.save();
  return getReceiverDetail(receiver.id);
}

async function terminateReceiver(id, reason) {
  const receiver = await Receiver.findOne({id});
  if (!receiver) return {ok: false, message: 'Receiver not found.', status: 404};
  receiver.status = 'inactive';
  receiver.rejectionReason =
    String(reason || '').trim() ||
    receiver.rejectionReason ||
    'Profile terminated by admin.';
  await receiver.save();
  return getReceiverDetail(receiver.id);
}

/**
 * Per-receiver list metrics shared by the admin and agent receiver tables.
 * Same numbers the admin list shows: calls, talk time, coins split by source,
 * and gross revenue.
 */
async function receiverListMetrics(receivers) {
  const ids = receivers.map(r => r.id);
  const [grossMap, callsMap, sourceMap, talkMap] = await Promise.all([
    grossByReceiver({receiverIds: ids}),
    connectedCallsByReceiver(ids),
    giftAndChatInrByReceiver(ids),
    talkSecondsByReceiver(ids),
  ]);

  const metrics = new Map();
  for (const receiver of receivers) {
    const coinsEarned = coinValue.inrToCoins(Number(receiver.earnings) || 0);
    const split = withSourceBreakdown({coinsEarned}, sourceMap.get(receiver.id));
    const talkSeconds = talkMap.get(receiver.id) || 0;
    metrics.set(receiver.id, {
      calls: callsMap.get(receiver.id) || 0,
      revenue: Math.round(grossMap.get(receiver.id) || 0),
      coinsEarned,
      callCoinsEarned: split.callCoinsEarned,
      giftCoinsEarned: split.giftCoinsEarned,
      chatCoinsEarned: split.chatCoinsEarned,
      talkSeconds,
      talkTimeLabel: formatTalkTime(talkSeconds),
    });
  }
  return metrics;
}

module.exports = {
  receiverStage,
  receiverCode,
  receiverListMetrics,
  formatTalkTime,
  listReceivers,
  getReceiverStats,
  getReceiverDetail,
  updateReceiverStatus,
  updateReceiverProfile,
  assignReceiverAgent,
  listPendingReceivers,
  approveReceiver,
  rejectReceiver,
  requestChanges,
  terminateReceiver,
};
