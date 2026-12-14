const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const {v4: uuidv4} = require('uuid');
const Agent = require('../models/Agent');
const Receiver = require('../models/Receiver');

const {agentShareRate} = require('./callSplit.service');
const {grossByReceiver, talkValueForReceivers} = require('./revenue.service');
const coinValue = require('./coinValue.service');
const {receiverListMetrics, formatTalkTime} = require('./adminReceivers.service');
const storageService = require('./storage.service');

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

async function nextAgentCode() {
  const count = await Agent.countDocuments();
  let attempt = count + 1;
  for (let i = 0; i < 50; i += 1) {
    const code = `AGT${String(attempt).padStart(3, '0')}`;
    // eslint-disable-next-line no-await-in-loop
    const exists = await Agent.exists({agentCode: code});
    if (!exists) return code;
    attempt += 1;
  }
  return `AGT${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

async function getReceiverMetricsByAgentIds(agentIds) {
  if (!agentIds.length) return new Map();

  const rows = await Receiver.aggregate([
    {$match: {agentId: {$in: agentIds}}},
    {
      $group: {
        _id: '$agentId',
        receivers: {$sum: 1},
        activeReceivers: {
          $sum: {$cond: [{$eq: ['$status', 'active']}, 1, 0]},
        },
        blocked: {
          $sum: {$cond: [{$eq: ['$status', 'rejected']}, 1, 0]},
        },
        inactive: {
          $sum: {
            $cond: [
              {
                $in: [
                  '$status',
                  ['inactive', 'draft', 'pending_onboarding', 'pending_review'],
                ],
              },
              1,
              0,
            ],
          },
        },
        earnings: {$sum: {$ifNull: ['$earnings', 0]}},
        totalCalls: {$sum: {$ifNull: ['$totalCalls', 0]}},
      },
    },
  ]);

  const agentReceivers = agentIds.length
    ? await Receiver.find({agentId: {$in: agentIds}}).select('id agentId pendingEarnings earnings').lean()
    : [];
  const grossMap = await grossByReceiver({receiverIds: agentReceivers.map(r => r.id)});
  const grossByAgent = new Map();
  const pendingByAgent = new Map();
  for (const r of agentReceivers) {
    grossByAgent.set(r.agentId, (grossByAgent.get(r.agentId) || 0) + (grossMap.get(r.id) || 0));
    pendingByAgent.set(r.agentId, (pendingByAgent.get(r.agentId) || 0) + (Number(r.pendingEarnings) || 0));
  }

  // Sum the same per-receiver metrics the receivers table shows (calls, talk time, coins by source).
  const perReceiver = await receiverListMetrics(agentReceivers);
  const sumsByAgent = new Map();
  for (const r of agentReceivers) {
    const m = perReceiver.get(r.id);
    if (!m) continue;
    const sums = sumsByAgent.get(r.agentId) || {calls: 0, talkSeconds: 0, coinsEarned: 0, callCoinsEarned: 0, giftCoinsEarned: 0, chatCoinsEarned: 0};
    for (const key of Object.keys(sums)) sums[key] += Number(m[key]) || 0;
    sumsByAgent.set(r.agentId, sums);
  }

  const map = new Map();
  for (const row of rows) {
    const earnings = row.earnings || 0;
    const revenue = Math.round(grossByAgent.get(row._id) || 0);
    const commission = Math.round(earnings * agentShareRate());
    const sums = sumsByAgent.get(row._id) || {};
    map.set(row._id, {
      receivers: row.receivers || 0,
      activeReceivers: row.activeReceivers || 0,
      blocked: row.blocked || 0,
      inactive: row.inactive || 0,
      earnings,
      revenue,
      commission,
      pending: Math.round((pendingByAgent.get(row._id) || 0) * agentShareRate()),
      totalCalls: row.totalCalls || 0,
      calls: sums.calls || 0,
      talkSeconds: sums.talkSeconds || 0,
      coinsEarned: sums.coinsEarned || 0,
      callCoinsEarned: sums.callCoinsEarned || 0,
      giftCoinsEarned: sums.giftCoinsEarned || 0,
      chatCoinsEarned: sums.chatCoinsEarned || 0,
    });
  }
  return map;
}

function emptyMetrics() {
  return {
    receivers: 0,
    activeReceivers: 0,
    blocked: 0,
    inactive: 0,
    earnings: 0,
    revenue: 0,
    commission: 0,
    pending: 0,
    totalCalls: 0,
    calls: 0,
    talkSeconds: 0,
    coinsEarned: 0,
    callCoinsEarned: 0,
    giftCoinsEarned: 0,
    chatCoinsEarned: 0,
  };
}

/** Signs the stored avatar so the admin panel can load it (the agent app does the same). */
async function withAvatarAccess(item) {
  if (!item || !item.avatarUrl) return item;
  const url = await storageService.toAccessUrl(item.avatarUrl);
  return {...item, avatarUrl: url || item.avatarUrl};
}

function toListItem(agent, metrics, rank) {
  const m = metrics || emptyMetrics();
  return {
    id: agent.id,
    code: agent.agentCode?.startsWith('#')
      ? agent.agentCode
      : `#${agent.agentCode}`,
    name: agent.name,
    phone: agent.phone || '',
    email: agent.email,
    location: agent.location || '',
    profileLimit: agent.profileLimit ?? null,
    perMinuteCharge: agent.perMinuteCharge ?? null,
    joinedAt: formatDateLabel(agent.createdAt),
    lastActive: formatRelative(agent.updatedAt),
    receivers: m.receivers,
    calls: m.calls || 0,
    talkTimeLabel: formatTalkTime(m.talkSeconds || 0),
    coinsEarned: m.coinsEarned || 0,
    callCoinsEarned: m.callCoinsEarned || 0,
    giftCoinsEarned: m.giftCoinsEarned || 0,
    chatCoinsEarned: m.chatCoinsEarned || 0,
    // Real figures: receivers' total earnings, the agent's stored earnings,
    // and what is still unpaid (no agent payouts are recorded yet, so all of it).
    revenue: m.earnings,
    commission: Math.round(Number(agent.earnings) || 0),
    pending: Math.round(Number(agent.earnings) || 0),
    rank,
    status: agent.isActive ? 'active' : 'inactive',
    highRevenue: false,
    topCommission: false,
    avatarUrl: agent.avatarUrl || '',
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
  };
}

async function listAgents({
  q = '',
  status = 'all',
  tab = 'all',
  page = 1,
  limit = 10,
  dateFrom,
  dateTo,
} = {}) {
  const filter = {};

  if (status === 'active' || tab === 'active') filter.isActive = true;
  if (status === 'inactive' || tab === 'inactive') filter.isActive = false;

  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }

  const query = String(q || '').trim();
  if (query) {
    const rx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      {name: rx},
      {email: rx},
      {phone: rx},
      {agentCode: rx},
      {id: rx},
    ];
  }

  const agents = await Agent.find(filter).sort({createdAt: -1}).lean();
  const metricsMap = await getReceiverMetricsByAgentIds(agents.map(a => a.id));

  let items = agents.map(agent => {
    const metrics = metricsMap.get(agent.id) || emptyMetrics();
    return {agent, metrics};
  });

  items.sort((a, b) => b.metrics.revenue - a.metrics.revenue);

  const ranked = items.map((entry, index) => {
    const item = toListItem(entry.agent, entry.metrics, index + 1);
    return item;
  });

  const revenueCutoff = ranked[Math.max(0, Math.ceil(ranked.length * 0.25) - 1)]?.revenue || 0;
  const commissionCutoff =
    [...ranked].sort((a, b) => b.commission - a.commission)[
      Math.max(0, Math.ceil(ranked.length * 0.25) - 1)
    ]?.commission || 0;

  let filtered = ranked.map(item => ({
    ...item,
    highRevenue: item.revenue > 0 && item.revenue >= revenueCutoff,
    topCommission: item.commission > 0 && item.commission >= commissionCutoff,
  }));

  if (tab === 'high') {
    filtered = filtered.filter(item => item.highRevenue);
  }
  if (tab === 'commission') {
    filtered = filtered.filter(item => item.topCommission);
  }

  const total = filtered.length;
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 10));
  const start = (pageNum - 1) * pageSize;
  const pageItems = await Promise.all(
    filtered.slice(start, start + pageSize).map(withAvatarAccess),
  );

  return {
    agents: pageItems,
    pagination: {
      page: pageNum,
      limit: pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

async function getAgentStats() {
  const [totalAgents, activeAgents, agents] = await Promise.all([
    Agent.countDocuments(),
    Agent.countDocuments({isActive: true}),
    Agent.find({}).select('id').lean(),
  ]);

  const metricsMap = await getReceiverMetricsByAgentIds(agents.map(a => a.id));
  let totalCommission = 0;
  let totalRevenue = 0;
  const ranked = [];

  for (const agent of agents) {
    const m = metricsMap.get(agent.id) || emptyMetrics();
    totalCommission += m.commission;
    totalRevenue += m.revenue;
    ranked.push(m.revenue);
  }

  ranked.sort((a, b) => b - a);
  const topPerforming = ranked.filter(v => v > 0).slice(0, Math.max(1, Math.ceil(ranked.length * 0.1))).length;

  return {
    totalAgents,
    activeAgents,
    topPerforming: Math.min(activeAgents, topPerforming || 0),
    totalCommission,
    totalRevenue,
    totalCommissionLabel: formatInrCompact(totalCommission),
    revenueViaAgentsLabel: formatInrCompact(totalRevenue),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

/** Indian mobile → "+91XXXXXXXXXX", or null when invalid. */
function normalizeIndianMobile(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

/** 12 chars, always mixed case + digit + symbol, no look-alike characters. */
function generateAgentPassword() {
  const sets = [
    'ABCDEFGHJKLMNPQRSTUVWXYZ',
    'abcdefghijkmnpqrstuvwxyz',
    '23456789',
    '@#$%&*',
  ];
  const all = sets.join('');
  const pick = chars => chars[crypto.randomInt(chars.length)];
  const out = sets.map(pick);
  while (out.length < 12) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

async function createAgent({
  name,
  email,
  phone,
  location,
  profileLimit,
  perMinuteCharge,
  password,
}) {
  const normalizedEmail = String(email || '').toLowerCase().trim();
  const normalizedName = String(name || '').trim();
  const normalizedLocation = String(location || '').trim();
  if (!normalizedName) {
    return {ok: false, message: 'Agent name or organization name is required.'};
  }
  if (normalizedName.length > 120) {
    return {ok: false, message: 'Name must be 120 characters or fewer.'};
  }
  if (!normalizedLocation) return {ok: false, message: 'Location is required.'};
  const mobile = normalizeIndianMobile(phone);
  if (!mobile) {
    return {ok: false, message: 'Enter a valid 10-digit Indian mobile number.'};
  }
  if (!EMAIL_RE.test(normalizedEmail)) {
    return {ok: false, message: 'Enter a valid email ID.'};
  }
  const limit = Number(profileLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
    return {ok: false, message: 'Number of profiles must be a whole number from 1 to 10000.'};
  }
  const charge = Number(perMinuteCharge);
  if (!Number.isFinite(charge) || charge < 0 || charge > 100000) {
    return {ok: false, message: 'Per minute charges must be a valid amount.'};
  }
  const providedPassword = String(password || '');
  if (providedPassword && providedPassword.length < MIN_PASSWORD) {
    return {
      ok: false,
      message: `Password must be at least ${MIN_PASSWORD} characters, or leave it empty to auto-generate.`,
    };
  }

  const existing = await Agent.findOne({email: normalizedEmail});
  if (existing) return {ok: false, message: 'An agent with this email already exists.'};
  const phoneTaken = await Agent.exists({phone: mobile});
  if (phoneTaken) {
    return {ok: false, message: 'An agent with this mobile number already exists.'};
  }

  const code = await nextAgentCode();
  const tempPassword = providedPassword || generateAgentPassword();

  const agent = await Agent.create({
    id: uuidv4(),
    email: normalizedEmail,
    name: normalizedName,
    phone: mobile,
    location: normalizedLocation,
    profileLimit: limit,
    perMinuteCharge: Math.round(charge * 100) / 100,
    agentCode: code,
    avatarUrl: '',
    passwordHash: await bcrypt.hash(tempPassword, 10),
    isActive: true,
  });

  const item = await withAvatarAccess(toListItem(agent, emptyMetrics(), 0));
  return {
    ok: true,
    agent: item,
    temporaryPassword: tempPassword,
  };
}

async function getAgentDetail(id) {
  const agent = await Agent.findOne({
    $or: [{id}, {agentCode: String(id).replace(/^#/, '')}],
  });
  if (!agent) return {ok: false, message: 'Agent not found.'};

  const allAgents = await Agent.find({}).select('id').lean();
  const allMetrics = await getReceiverMetricsByAgentIds(allAgents.map(a => a.id));
  const rankedIds = allAgents
    .map(a => ({id: a.id, revenue: (allMetrics.get(a.id) || emptyMetrics()).revenue}))
    .sort((a, b) => b.revenue - a.revenue);
  const rank = Math.max(1, rankedIds.findIndex(r => r.id === agent.id) + 1);
  const metrics = allMetrics.get(agent.id) || emptyMetrics();

  const receivers = await Receiver.find({agentId: agent.id})
    .sort({earnings: -1})
    .limit(20)
    .lean();

  const ownReceiverIds = (await Receiver.find({agentId: agent.id}).select('id').lean()).map(r => r.id);
  const onlineNowCount = await Receiver.countDocuments({agentId: agent.id, status: 'active', isOnline: true});
  const dayMs = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  // Revenue = total talk value of this agent's receivers (paid minutes), same basis as the admin dashboard.
  const talkAll = await talkValueForReceivers({receiverIds: ownReceiverIds});
  const grossLast30 = (
    await talkValueForReceivers({receiverIds: ownReceiverIds, from: new Date(nowMs - 30 * dayMs)})
  ).total;
  const grossPrev30 = (
    await talkValueForReceivers({
      receiverIds: ownReceiverIds,
      from: new Date(nowMs - 60 * dayMs),
      to: new Date(nowMs - 30 * dayMs),
    })
  ).total;
  const growthPct =
    grossPrev30 > 0
      ? Math.round(((grossLast30 - grossPrev30) / grossPrev30) * 100)
      : grossLast30 > 0 ? 100 : 0;

  const receiverGross = await grossByReceiver({receiverIds: receivers.map(r => r.id)});
  const listItem = await withAvatarAccess(toListItem(agent, metrics, rank));

  // Commission figures are real: agent share (40%) of the receivers' earnings
  // ledger, grouped by IST month. Pending / available come from each
  // receiver's pendingEarnings / walletBalance, with the same 40% share.
  const EarningLedger = require('../models/EarningLedger');
  const agentReceivers = await Receiver.find({agentId: agent.id})
    .select('id pendingEarnings walletBalance')
    .lean();
  const agentReceiverIds = agentReceivers.map(r => r.id);

  const ledgerByMonth = agentReceiverIds.length
    ? await EarningLedger.aggregate([
        {
          $match: {
            receiverId: {$in: agentReceiverIds},
            source: {$ne: 'withdrawal'},
          },
        },
        {
          $group: {
            _id: {
              $dateToString: {
                format: '%Y-%m',
                date: '$createdAt',
                timezone: 'Asia/Kolkata',
              },
            },
            // Agent's own share as credited on each ledger row (not a ratio of the receiver's amount).
            total: {$sum: {$ifNull: ['$meta.agentInr', 0]}},
          },
        },
      ])
    : [];

  const monthTotals = new Map(
    ledgerByMonth.map(row => [row._id, Number(row.total) || 0]),
  );
  const totalEarnedInr = Math.round(
    [...monthTotals.values()].reduce((s, v) => s + v, 0),
  );

  const earningsTrend = [];
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(15); // avoid month-end overflow when stepping back
    d.setMonth(d.getMonth() - i);
    const key = d.toLocaleDateString('en-CA', {timeZone: 'Asia/Kolkata'}).slice(0, 7);
    earningsTrend.push({
      month: d.toLocaleString('en-US', {month: 'short', timeZone: 'Asia/Kolkata'}),
      value: Math.round(monthTotals.get(key) || 0),
    });
  }

  const pendingInr = Math.round(
    agentReceivers.reduce((s, r) => s + (Number(r.pendingEarnings) || 0), 0) *
      agentShareRate(),
  );
  // Available = commission the agent has been credited (calls + gifts), less
  // payouts. Agents have no payout records yet, so nothing is deducted.
  const availableBalance = Math.round(Math.max(0, Number(agent.earnings) || 0));

  return {
    ok: true,
    agent: {
      ...listItem,
      availableBalance,
      team: {
        totalReceivers: metrics.receivers,
        activeReceivers: metrics.activeReceivers,
        onlineNow: onlineNowCount,
        blocked: metrics.blocked,
        inactive: metrics.inactive,
      },
      commissionDashboard: {
        totalEarned: totalEarnedInr,
        pending: pendingInr,
        available: availableBalance,
        // Lifetime = everything earned so far (no separate lifetime source).
        lifetimeEarnings: totalEarnedInr,
        totalRevenueGenerated: talkAll.total,
      },
      revenueAnalytics: {
        totalRevenue: talkAll.total,
        avgRevPerReceiver: metrics.receivers
          ? Math.round(talkAll.total / metrics.receivers)
          : 0,
        monthlyRevenue: Math.round(grossLast30),
        growthPct,
        revenueRank: rank,
      },
      earningsTrend,
      receiverPerformance: receivers.map(r => ({
        id: r.id,
        name: r.name,
        calls: r.totalCalls || 0,
        coinsEarned: coinValue.inrToCoins(r.earnings || 0),
        revenue: Math.round(receiverGross.get(r.id) || 0),
        commission: Math.round((r.earnings || 0) * agentShareRate()),
        status:
          r.status === 'active'
            ? 'active'
            : r.status === 'rejected'
              ? 'blocked'
              : 'inactive',
        statusKey: r.status,
        stage: require('./adminReceivers.service').receiverStage(r),
      })),
      timeline: [
        {
          id: 't1',
          title: 'Joined the platform',
          detail: formatDateLabel(agent.createdAt),
          tone: 'pink',
        },
        {
          id: 't2',
          title: 'First receiver onboarded',
          detail:
            receivers.length > 0
              ? formatDateLabel(
                  receivers
                    .slice()
                    .sort(
                      (a, b) =>
                        new Date(a.createdAt) - new Date(b.createdAt),
                    )[0]?.createdAt,
                )
              : 'No receivers yet',
          tone: 'amber',
        },
        {
          id: 't3',
          title:
            metrics.commission >= 100000
              ? 'Reached ₹ 1L commission'
              : 'Building commission',
          detail:
            metrics.commission >= 100000
              ? 'Milestone unlocked'
              : `Current: ₹ ${metrics.commission.toLocaleString('en-IN')}`,
          tone: 'green',
        },
        {
          id: 't4',
          title: `Ranked #${rank} by revenue`,
          detail: 'Current standing',
          tone: 'purple',
        },
      ],
    },
  };
}

async function updateAgent(id, payload = {}) {
  const agent = await Agent.findOne({id});
  if (!agent) return {ok: false, message: 'Agent not found.'};

  // Same rules as Create. Fields left out of the request keep their value.
  const name = payload.name !== undefined ? String(payload.name).trim() : agent.name;
  if (!name) return {ok: false, message: 'Agent name or organization name is required.'};
  if (name.length > 120) return {ok: false, message: 'Name must be 120 characters or fewer.'};

  const location =
    payload.location !== undefined ? String(payload.location).trim() : agent.location;
  if (!location) return {ok: false, message: 'Location is required.'};

  let mobile = agent.phone;
  if (payload.phone !== undefined) {
    mobile = normalizeIndianMobile(payload.phone);
    if (!mobile) return {ok: false, message: 'Enter a valid 10-digit Indian mobile number.'};
    const phoneTaken = await Agent.exists({phone: mobile, id: {$ne: agent.id}});
    if (phoneTaken) return {ok: false, message: 'An agent with this mobile number already exists.'};
  }

  let email = agent.email;
  if (payload.email !== undefined) {
    email = String(payload.email).toLowerCase().trim();
    if (!EMAIL_RE.test(email)) return {ok: false, message: 'Enter a valid email ID.'};
    const clash = await Agent.findOne({email, id: {$ne: agent.id}});
    if (clash) return {ok: false, message: 'Email already in use.'};
  }

  let profileLimit = agent.profileLimit;
  if (payload.profileLimit !== undefined) {
    const limit = Number(payload.profileLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      return {ok: false, message: 'Number of profiles must be a whole number from 1 to 10000.'};
    }
    profileLimit = limit;
  }

  let perMinuteCharge = agent.perMinuteCharge;
  if (payload.perMinuteCharge !== undefined) {
    const charge = Number(payload.perMinuteCharge);
    if (!Number.isFinite(charge) || charge < 0 || charge > 100000) {
      return {ok: false, message: 'Per minute charges must be a valid amount.'};
    }
    perMinuteCharge = Math.round(charge * 100) / 100;
  }

  // Blank password = keep the current one.
  const newPassword = String(payload.password || '');
  if (newPassword && newPassword.length < MIN_PASSWORD) {
    return {ok: false, message: `Password must be at least ${MIN_PASSWORD} characters, or leave it empty.`};
  }

  agent.name = name;
  agent.location = location;
  agent.phone = mobile;
  agent.email = email;
  agent.profileLimit = profileLimit;
  agent.perMinuteCharge = perMinuteCharge;
  if (newPassword) agent.passwordHash = await bcrypt.hash(newPassword, 10);
  if (payload.avatarUrl !== undefined) {
    agent.avatarUrl = String(payload.avatarUrl).trim();
  }
  if (payload.isActive !== undefined) {
    agent.isActive = Boolean(payload.isActive);
  }

  await agent.save();
  const detail = await getAgentDetail(agent.id);
  return detail;
}

async function resetAgentPassword(id, newPassword) {
  const agent = await Agent.findOne({id});
  if (!agent) return {ok: false, message: 'Agent not found.'};

  const password =
    newPassword && String(newPassword).length >= 6
      ? String(newPassword)
      : `Agent@${crypto.randomBytes(3).toString('hex')}`;

  agent.passwordHash = await bcrypt.hash(password, 10);
  await agent.save();
  return {ok: true, temporaryPassword: password};
}

async function getCommissionLedger(
  agentId,
  {page = 1, limit = 20, dateFrom, dateTo} = {},
) {
  const agent = await Agent.findOne({id: agentId}).lean();
  if (!agent) return {ok: false, message: 'Agent not found.'};

  const receivers = await Receiver.find({agentId})
    .select('id name')
    .lean();
  const receiverIds = receivers.map(r => r.id);
  const nameMap = new Map(receivers.map(r => [r.id, r.name]));

  if (!receiverIds.length) {
    return {
      ok: true,
      ledger: [],
      pagination: {
        page: 1,
        limit: Number(limit) || 20,
        total: 0,
        totalPages: 1,
      },
      summary: {
        totalCommission: 0,
        totalCommissionLabel: formatInrCompact(0),
        entries: 0,
      },
    };
  }

  const EarningLedger = require('../models/EarningLedger');
  const filter = {
    receiverId: {$in: receiverIds},
    source: {$ne: 'withdrawal'},
  };

  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (pageNum - 1) * pageSize;

  const [total, rows, sumAgg] = await Promise.all([
    EarningLedger.countDocuments(filter),
    EarningLedger.find(filter)
      .sort({createdAt: -1})
      .skip(skip)
      .limit(pageSize)
      .lean(),
    EarningLedger.aggregate([
      {$match: filter},
      {
        $group: {
          _id: null,
          total: {$sum: {$ifNull: ['$amountInr', 0]}},
        },
      },
    ]),
  ]);

  const earningsTotal = Number(sumAgg[0]?.total) || 0;
  const totalCommission = Math.round(earningsTotal * agentShareRate());

  const ledger = rows.map(row => {
    const amountInr = Number(row.amountInr) || 0;
    const commission = Math.round(amountInr * agentShareRate());
    return {
      id: row.id,
      date: formatDateLabel(row.createdAt),
      dateIso: row.createdAt
        ? new Date(row.createdAt).toISOString()
        : null,
      receiverId: row.receiverId,
      receiverName: nameMap.get(row.receiverId) || row.receiverId,
      source: row.source,
      sourceLabel:
        row.source === 'video_call'
          ? 'Video Call'
          : row.source === 'gift'
            ? 'Gift'
            : row.source === 'chat'
              ? 'Chat'
              : row.source === 'adjustment'
                ? 'Adjustment'
                : String(row.source || 'Earning'),
      receiverEarnings: amountInr,
      commission,
      coins: Number(row.coins) || 0,
      referenceId: row.referenceId || '',
    };
  });

  return {
    ok: true,
    ledger,
    pagination: {
      page: pageNum,
      limit: pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
    summary: {
      totalCommission,
      totalCommissionLabel: formatInrCompact(totalCommission),
      entries: total,
    },
  };
}

module.exports = {
  listAgents,
  getAgentStats,
  createAgent,
  getAgentDetail,
  updateAgent,
  resetAgentPassword,
  getCommissionLedger,
};
