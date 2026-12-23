const Caller = require('../models/Caller');
const Receiver = require('../models/Receiver');
const Call = require('../models/Call');
const Order = require('../models/Order');
const Withdrawal = require('../models/Withdrawal');
const UserReport = require('../models/UserReport');
const {countPlayStoreInstalls} = require('./appInstall.service');
const {getFailureSummary} = require('./failureEvent.service');
const {getActiveUserMetrics} = require('./activeUsers.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_BUCKETS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];

const {realPaidOrderFilter, paidAdminShareStages, adminEarningsSummary} = require('./revenue.service');
const {inrToCoins: toCoins} = require('./coinValue.service');

function coinsLabel(n) {
  return Math.round(n).toLocaleString('en-IN') + ' coins';
}
const EarningLedger = require('../models/EarningLedger');

function formatCompact(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(n >= 10_000 ? 1 : 1).replace(/\.0$/, '')}K`;
  }
  return n.toLocaleString('en-IN');
}

function formatInrCompact(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) {
    return `₹${(n / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`;
  }
  if (n >= 1_000) {
    return `₹${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return `₹${n.toLocaleString('en-IN', {
    maximumFractionDigits: 0,
  })}`;
}

function formatInrFull(value) {
  const n = Number(value) || 0;
  return `₹${n.toLocaleString('en-IN', {
    minimumFractionDigits: n % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function relativeTime(date) {
  if (!date) return '';
  const ms = Date.now() - new Date(date).getTime();
  const mins = Math.max(0, Math.floor(ms / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function hourBucket(date) {
  // Hour-of-day in IST, snapped to 2h buckets.
  const ms = new Date(date).getTime() + 330 * 60 * 1000;
  const h = Math.floor((ms % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
  return Math.floor(h / 2) * 2;
}

// Dashboard ranges are calendar-day based in IST: "Today" starts at IST
// midnight, "Last 7 Days" = today + previous 6 days, etc.
const TZ = 'Asia/Kolkata';
const TZ_OFFSET_MS = 330 * 60 * 1000;
const ALLOWED_RANGES = [1, 7, 30, 90, 3650];

function normalizeRange(value, fallback = 7) {
  const n = Number(value);
  return ALLOWED_RANGES.includes(n) ? n : fallback;
}

function istDayStart(ts = Date.now()) {
  const shifted = ts + TZ_OFFSET_MS;
  return shifted - (shifted % DAY_MS) - TZ_OFFSET_MS;
}

function rangeStart(days) {
  return new Date(istDayStart() - (days - 1) * DAY_MS);
}

function paidInRange(since) {
  return realPaidOrderFilter({
    $or: [{paidAt: {$gte: since}}, {paidAt: null, createdAt: {$gte: since}}],
  });
}

async function buildRevenueSeries(days = 7) {
  const since = rangeStart(days);
  const hourly = days === 1;
  // Admin earnings only: the admin share of each call, gift and chat (meta.adminInr).
  const rows = await EarningLedger.aggregate([
    ...paidAdminShareStages({from: since}),
    {
      $group: {
        _id: {
          $dateToString: {
            format: hourly ? '%H' : '%Y-%m-%d',
            date: '$createdAt',
            timezone: TZ,
          },
        },
        total: {$sum: '$meta.adminInr'},
      },
    },
  ]);

  const byKey = new Map(rows.map(r => [r._id, toCoins(Number(r.total) || 0)]));
  const series = [];

  if (hourly) {
    for (let h = 0; h < 24; h += 1) {
      const key = String(h).padStart(2, '0');
      series.push({day: `${h}h`, date: key, value: byKey.get(key) || 0});
    }
    return series;
  }

  for (let i = 0; i < days; i += 1) {
    // Midday of each IST day so the label math never straddles midnight.
    const d = new Date(since.getTime() + i * DAY_MS + 12 * 60 * 60 * 1000);
    const key = d.toLocaleDateString('en-CA', {timeZone: TZ});
    const label =
      days <= 7
        ? d.toLocaleDateString('en-US', {timeZone: TZ, weekday: 'short'})
        : d.toLocaleDateString('en-IN', {
            timeZone: TZ,
            day: 'numeric',
            month: 'short',
          });
    series.push({day: label, date: key, value: byKey.get(key) || 0});
  }
  return series;
}

async function buildActivityFeed(limit = 10) {
  const [newCallers, recharges, calls, reports] = await Promise.all([
    Caller.find({})
      .sort({createdAt: -1})
      .limit(limit)
      .select('id name createdAt')
      .lean(),
    Order.find(realPaidOrderFilter())
      .sort({paidAt: -1, createdAt: -1})
      .limit(limit)
      .select('id userId amount purpose paidAt createdAt')
      .lean(),
    Call.find({})
      .sort({createdAt: -1})
      .limit(limit)
      .select('id callerId receiverId status createdAt connectedAt')
      .lean(),
    UserReport.find({})
      .sort({createdAt: -1})
      .limit(limit)
      .select('id reporterId reporterRole reason createdAt')
      .lean(),
  ]);

  const callerIds = [
    ...new Set([
      ...recharges.map(o => o.userId).filter(Boolean),
      ...calls.map(c => c.callerId).filter(Boolean),
      ...reports
        .filter(r => r.reporterRole === 'caller')
        .map(r => r.reporterId)
        .filter(Boolean),
    ]),
  ];
  const receiverIds = [
    ...new Set(calls.map(c => c.receiverId).filter(Boolean)),
  ];

  const [callers, receivers] = await Promise.all([
    Caller.find({id: {$in: callerIds}}).select('id name').lean(),
    Receiver.find({id: {$in: receiverIds}}).select('id name').lean(),
  ]);
  const callerName = new Map(callers.map(c => [c.id, c.name || 'Caller']));
  const receiverName = new Map(
    receivers.map(r => [r.id, r.name || 'Receiver']),
  );

  const events = [];

  for (const row of newCallers) {
    events.push({
      id: `reg-${row.id}`,
      title: row.name || 'New caller',
      detail: 'New user registered',
      time: relativeTime(row.createdAt),
      at: new Date(row.createdAt).getTime(),
      tone: 'pink',
    });
  }

  for (const row of recharges) {
    const name = callerName.get(row.userId) || 'Caller';
    const amount = Number(row.amount) || 0;
    const detail =
      row.purpose === 'vip'
        ? `Bought VIP · ${formatInrFull(amount)}`
        : `Recharged ${formatInrFull(amount)}`;
    events.push({
      id: `pay-${row.id}`,
      title: name,
      detail,
      time: relativeTime(row.paidAt || row.createdAt),
      at: new Date(row.paidAt || row.createdAt).getTime(),
      tone: 'amber',
    });
  }

  for (const row of calls) {
    const from = callerName.get(row.callerId) || 'Caller';
    const to = receiverName.get(row.receiverId) || 'Receiver';
    const live = ['ringing', 'accepted', 'connected'].includes(row.status);
    events.push({
      id: `call-${row.id}`,
      title: `${from} → ${to}`,
      detail: live ? 'Call started' : `Call ${row.status}`,
      time: relativeTime(row.connectedAt || row.createdAt),
      at: new Date(row.connectedAt || row.createdAt).getTime(),
      tone: 'green',
    });
  }

  for (const row of reports) {
    events.push({
      id: `rpt-${row.id}`,
      title:
        row.reporterRole === 'caller'
          ? callerName.get(row.reporterId) || 'User'
          : 'User report',
      detail: row.reason
        ? `Report submitted · ${row.reason}`
        : 'Report submitted',
      time: relativeTime(row.createdAt),
      at: new Date(row.createdAt).getTime(),
      tone: 'blue',
    });
  }

  return events
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map(({at, ...rest}) => rest);
}

async function buildIdealTime(days = 7) {
  const since = rangeStart(days);
  const calls = await Call.find({
    createdAt: {$gte: since},
    durationSeconds: {$gt: 0},
  })
    .select('callerId receiverId durationSeconds connectedAt startedAt createdAt')
    .lean();

  const callerCall = Object.fromEntries(HOUR_BUCKETS.map(h => [h, 0]));
  const receiverCall = Object.fromEntries(HOUR_BUCKETS.map(h => [h, 0]));
  const callerActors = Object.fromEntries(
    HOUR_BUCKETS.map(h => [h, new Set()]),
  );
  const receiverActors = Object.fromEntries(
    HOUR_BUCKETS.map(h => [h, new Set()]),
  );

  for (const call of calls) {
    const when = call.connectedAt || call.startedAt || call.createdAt;
    if (!when) continue;
    const bucket = hourBucket(when);
    const hours = Math.max(0, Number(call.durationSeconds) || 0) / 3600;
    callerCall[bucket] += hours;
    receiverCall[bucket] += hours;
    if (call.callerId) callerActors[bucket].add(call.callerId);
    if (call.receiverId) receiverActors[bucket].add(call.receiverId);
  }

  // Presence proxy: chatLastSeenAt hour-of-day for "online/app" engagement.
  const [callerSeen, receiverSeen] = await Promise.all([
    Caller.find({
      chatLastSeenAt: {$gte: since},
    })
      .select('id chatLastSeenAt')
      .lean(),
    Receiver.find({
      $or: [{chatLastSeenAt: {$gte: since}}, {isOnline: true}],
    })
      .select('id chatLastSeenAt isOnline updatedAt')
      .lean(),
  ]);

  for (const row of callerSeen) {
    if (!row.chatLastSeenAt) continue;
    const bucket = hourBucket(row.chatLastSeenAt);
    callerActors[bucket].add(row.id);
  }
  for (const row of receiverSeen) {
    const when = row.chatLastSeenAt || row.updatedAt;
    if (!when) continue;
    const bucket = hourBucket(when);
    receiverActors[bucket].add(row.id);
  }

  const toBuckets = (callMap, actorMap, sessionHours) =>
    HOUR_BUCKETS.map(hour => {
      const call = Number((callMap[hour] / days).toFixed(2));
      const actors = actorMap[hour]?.size || 0;
      const onlineRaw = call + (actors / days) * sessionHours;
      const online = Number(Math.max(call, onlineRaw).toFixed(2));
      const idle = Number(Math.max(0, online - call).toFixed(2));
      return {hour, call, online, idle};
    });

  return {
    receiverActivity: toBuckets(receiverCall, receiverActors, 1.2),
    callerActivity: toBuckets(callerCall, callerActors, 0.25),
  };
}

/**
 * Dashboard overview — all live Mongo aggregates. Each section has its own
 * range so the admin UI can filter them independently.
 * @param {{
 *   kpiDays?: number, revenueDays?: number, idleDays?: number,
 *   sections?: string[]
 * }} opts
 */
async function getDashboardOverview({
  kpiDays = 7,
  revenueDays = 7,
  idleDays = 7,
  sections = ['kpis', 'revenue', 'idle', 'activity'],
} = {}) {
  const want = new Set(sections);
  const ranges = {
    kpiDays: normalizeRange(kpiDays),
    revenueDays: normalizeRange(revenueDays),
    idleDays: normalizeRange(idleDays),
  };

  const [kpis, revenueSeries, activityFeed, idle] = await Promise.all([
    want.has('kpis') ? buildKpis(ranges.kpiDays) : null,
    want.has('revenue') ? buildRevenueSeries(ranges.revenueDays) : null,
    want.has('activity') ? buildActivityFeed(10) : null,
    want.has('idle') ? buildIdle(ranges.idleDays) : null,
  ]);

  return {
    ...ranges,
    generatedAt: new Date().toISOString(),
    ...(kpis || {}),
    ...(revenueSeries ? {revenueSeries} : {}),
    ...(activityFeed ? {activityFeed} : {}),
    ...(idle || {}),
  };
}

async function buildIdle(days) {
  const idealTime = await buildIdealTime(days);
  const receiverMax = Math.max(
    1,
    ...idealTime.receiverActivity.map(b => b.online),
  );
  const callerMax = Math.max(1, ...idealTime.callerActivity.map(b => b.online));
  return {
    receiverActivity: idealTime.receiverActivity,
    callerActivity: idealTime.callerActivity,
    receiverMaxY: Math.ceil(receiverMax),
    callerMaxY: Number(Math.max(0.5, callerMax).toFixed(1)),
  };
}

/**
 * KPI cards. Range-scoped: Downloads, New Users, New Receivers, Revenue,
 * Withdrawals. Point-in-time (unaffected by range): DAU/WAU/MAU,
 * Active Calls, Pending Verif.
 */
async function buildKpis(days) {
  const since = rangeStart(days);

  const [
    newCallers,
    newReceivers,
    activeCalls,
    pendingVerifications,
    activeUsers,
    revenueAgg,
    withdrawalsAgg,
    playInstallsTotal,
    playInstallsRange,
    failures,
  ] = await Promise.all([
    Caller.countDocuments({createdAt: {$gte: since}}),
    Receiver.countDocuments({createdAt: {$gte: since}}),
    Call.countDocuments({
      status: {$in: ['ringing', 'accepted', 'connected']},
    }),
    Receiver.countDocuments({status: 'agent_approved'}),
    getActiveUserMetrics(days),
    EarningLedger.aggregate([
      ...paidAdminShareStages({from: since}),
      {$group: {_id: null, total: {$sum: '$meta.adminInr'}}},
    ]),
    Withdrawal.aggregate([
      {
        $match: {
          status: {$in: ['paid', 'pending_review', 'approved']},
          createdAt: {$gte: since},
        },
      },
      {
        $group: {
          _id: null,
          total: {$sum: {$ifNull: ['$amountInr', 0]}},
          paid: {
            $sum: {
              $cond: [{$eq: ['$status', 'paid']}, {$ifNull: ['$amountInr', 0]}, 0],
            },
          },
        },
      },
    ]),
    countPlayStoreInstalls(),
    countPlayStoreInstalls(since),
    getFailureSummary(since),
  ]);

  const rangeRevenue = Number(revenueAgg?.[0]?.total) || 0;
  const withdrawalsTotal = Number(withdrawalsAgg?.[0]?.total) || 0;
  const withdrawalsPaid = Number(withdrawalsAgg?.[0]?.paid) || 0;

  // Downloads: first-time Caller app installs from Google Play, one per
  // device (see appInstall.service). Receiver APK installs never count.
  const downloads = playInstallsTotal;
  const {dau, wau, mau} = activeUsers;
  const rangeHint = days === 1 ? 'today' : `in last ${days} days`;

  const kpisTop = [
    {
      id: 'downloads',
      label: 'Downloads (Play Store)',
      value: formatCompact(downloads),
      hint: `+${formatCompact(playInstallsRange)} ${rangeHint}`,
      trend: playInstallsRange > 0 ? 'up' : undefined,
    },
    {
      id: 'dau',
      label: 'DAU',
      value: formatCompact(dau),
      hint: activeUsers.averaged ? '90-day average' : 'Active today (≥ 60s)',
    },
    {
      id: 'wau',
      label: 'WAU',
      value: formatCompact(wau),
      hint: activeUsers.averaged
        ? '90-day average'
        : '≥ 5 active days in last 7',
    },
    {
      id: 'mau',
      label: 'MAU',
      value: formatCompact(mau),
      hint: activeUsers.averaged
        ? '90-day average'
        : 'Active in ≥ 2 weeks of last 30',
    },
    {id: 'users', label: 'New Users', value: formatCompact(newCallers)},
  ];

  const kpisBottom = [
    {
      id: 'receivers',
      label: 'New Receivers',
      value: formatCompact(newReceivers),
    },
    {
      id: 'calls',
      label: 'Active Calls',
      value: formatCompact(activeCalls),
    },
    {
      id: 'pending',
      label: 'Pending Verif.',
      value: formatCompact(pendingVerifications),
    },
    {
      id: 'revenue',
      label: 'Actual Admin Earnings',
      value: formatInrCompact(rangeRevenue),
      hint: 'Paid transactions only',
      href: '/admin-earnings',
      trend: rangeRevenue > 0 ? 'up' : undefined,
    },
    {
      id: 'withdrawals',
      label: 'Withdrawals',
      value: coinsLabel(toCoins(withdrawalsTotal)),
    },
    {
      id: 'call_failure',
      label: 'Call Failure',
      value: formatCompact(failures.call.total),
      breakdown: [
        {id: 'network', label: 'Network Failure', value: failures.call.network},
        {id: 'api', label: 'API Failure', value: failures.call.api},
        {
          id: 'connection',
          label: 'Connection Failure',
          value: failures.call.connection,
        },
      ],
    },
    {
      id: 'payment_failure',
      label: 'Payment Failure',
      value: formatCompact(failures.payment.total),
      breakdown: [
        {
          id: 'network',
          label: 'Network Failure',
          value: failures.payment.network,
        },
        {id: 'api', label: 'API Failure', value: failures.payment.api},
        {
          id: 'gateway',
          label: 'Gateway Failure',
          value: failures.payment.gateway,
        },
      ],
    },
  ];

  return {
    kpisTop,
    kpisBottom,
    raw: {
      downloads,
      downloadsInRange: playInstallsRange,
      dau,
      wau,
      mau,
      newCallers,
      newReceivers,
      activeCalls,
      pendingVerifications,
      rangeRevenue,
      withdrawalsTotal,
      withdrawalsPaid,
    },
  };
}

/**
 * Idle receivers for the dashboard range: idle = time online − time on
 * connected calls, both clipped to [range start, now]. Most idle first.
 */
async function getIdleReceivers({days = 7, page = 1, limit = 10} = {}) {
  const ReceiverOnlineSession = require('../models/ReceiverOnlineSession');
  const rangeDays = normalizeRange(days);
  const pageSize = Math.min(50, Math.max(1, Number(limit) || 10));
  const nowDate = new Date();
  const now = nowDate.getTime();
  const since = rangeStart(rangeDays);

  const overlapSeconds = (startExpr, endExpr) => ({
    $divide: [
      {
        $subtract: [
          {$min: [endExpr, nowDate]},
          {$max: [startExpr, since]},
        ],
      },
      1000,
    ],
  });

  const [sessionRows, openIds, callRows] = await Promise.all([
    ReceiverOnlineSession.aggregate([
      {
        $match: {
          startedAt: {$lt: nowDate},
          $or: [{endedAt: null}, {endedAt: {$gt: since}}],
        },
      },
      {
        $project: {
          receiverId: 1,
          secs: overlapSeconds('$startedAt', {$ifNull: ['$endedAt', nowDate]}),
        },
      },
      {$match: {secs: {$gt: 0}}},
      {$group: {_id: '$receiverId', online: {$sum: '$secs'}}},
    ]),
    ReceiverOnlineSession.distinct('receiverId', {endedAt: null}),
    Call.aggregate([
      {
        $match: {
          connectedAt: {$ne: null, $lt: nowDate},
          $or: [
            {endedAt: {$gt: since}},
            {endedAt: null, status: 'connected'},
          ],
        },
      },
      {
        $project: {
          receiverId: 1,
          secs: overlapSeconds('$connectedAt', {$ifNull: ['$endedAt', nowDate]}),
        },
      },
      {$match: {secs: {$gt: 0}}},
      {$group: {_id: '$receiverId', onCall: {$sum: '$secs'}}},
    ]),
  ]);

  const online = new Map(sessionRows.map(r => [r._id, r.online]));

  // Receivers who went online before session tracking shipped have no open
  // row yet — count their current stretch from onlineStartedAt.
  const legacyOnline = await Receiver.find({
    isOnline: true,
    onlineStartedAt: {$ne: null, $lt: nowDate},
    id: {$nin: openIds},
  })
    .select('id onlineStartedAt')
    .lean();
  for (const r of legacyOnline) {
    const start = Math.max(new Date(r.onlineStartedAt).getTime(), since.getTime());
    const secs = (now - start) / 1000;
    if (secs > 0) online.set(r.id, (online.get(r.id) || 0) + secs);
  }

  const onCall = new Map(callRows.map(r => [r._id, r.onCall]));

  // Every active receiver is listed (0 idle when they weren't online), plus
  // anyone else who has online time in the range (e.g. suspended since).
  const activeIds = await Receiver.distinct('id', {status: 'active'});
  // Only receivers that still exist: sessions of deleted receivers must not show up.
  const existingIds = new Set(await Receiver.distinct('id'));
  const candidateIds = new Set(
    [...activeIds, ...online.keys()].filter(id => existingIds.has(id)),
  );

  const rows = [];
  for (const receiverId of candidateIds) {
    const onlineSecs = online.get(receiverId) || 0;
    const callSecs = Math.min(onlineSecs, onCall.get(receiverId) || 0);
    const idleSecs = onlineSecs - callSecs;
    rows.push({receiverId, onlineSecs, callSecs, idleSecs});
  }
  // Most idle first; ties by online time, then id for a stable page order.
  rows.sort(
    (a, b) =>
      b.idleSecs - a.idleSecs ||
      b.onlineSecs - a.onlineSecs ||
      a.receiverId.localeCompare(b.receiverId),
  );

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const slice = rows.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const profiles = await Receiver.find({id: {$in: slice.map(r => r.receiverId)}})
    .select('id name age level photos isOnline status')
    .lean();
  const byId = new Map(profiles.map(p => [p.id, p]));
  const minutes = secs => Math.round(secs / 60);
  // Photos are stored as S3 keys/URLs — sign them like the receivers list.
  const firstPhotos = slice.map(r => {
    const photos = byId.get(r.receiverId)?.photos;
    return Array.isArray(photos) && photos[0] ? photos[0] : '';
  });
  const avatarUrls = await require('./storage.service')
    .mapAccessUrls(firstPhotos)
    .catch(() => firstPhotos);

  return {
    rangeDays,
    page: currentPage,
    pageSize,
    total,
    totalPages,
    receivers: slice.map((r, i) => {
      const p = byId.get(r.receiverId) || {};
      return {
        rank: (currentPage - 1) * pageSize + i + 1,
        id: r.receiverId,
        name: p.name || 'Receiver',
        age: p.age ?? null,
        level: p.level ?? null,
        avatarUrl: (firstPhotos[i] && avatarUrls[i]) || '',
        isOnline: Boolean(p.isOnline),
        status: p.status || null,
        onlineMinutes: minutes(r.onlineSecs),
        callMinutes: minutes(r.callSecs),
        idleMinutes: minutes(r.idleSecs),
        utilizationPct:
          r.onlineSecs > 0 ? Math.round((r.callSecs / r.onlineSecs) * 100) : 0,
      };
    }),
  };
}
/**
 * Idle callers for the dashboard range: idle = time app-online − time on
 * connected calls, both clipped to [range start, now]. Most idle first.
 * Mirrors getIdleReceivers, but online time comes from CallerOnlineSession
 * (socket presence), and call time is matched on Call.callerId.
 */
async function getIdleCallers({days = 7, page = 1, limit = 10} = {}) {
  const CallerOnlineSession = require('../models/CallerOnlineSession');
  const rangeDays = normalizeRange(days);
  const pageSize = Math.min(50, Math.max(1, Number(limit) || 10));
  const nowDate = new Date();
  const since = rangeStart(rangeDays);

  const overlapSeconds = (startExpr, endExpr) => ({
    $divide: [
      {
        $subtract: [
          {$min: [endExpr, nowDate]},
          {$max: [startExpr, since]},
        ],
      },
      1000,
    ],
  });

  const [sessionRows, callRows] = await Promise.all([
    CallerOnlineSession.aggregate([
      {
        $match: {
          startedAt: {$lt: nowDate},
          $or: [{endedAt: null}, {endedAt: {$gt: since}}],
        },
      },
      {
        $project: {
          callerId: 1,
          secs: overlapSeconds('$startedAt', {$ifNull: ['$endedAt', nowDate]}),
        },
      },
      {$match: {secs: {$gt: 0}}},
      {$group: {_id: '$callerId', online: {$sum: '$secs'}}},
    ]),
    Call.aggregate([
      {
        $match: {
          connectedAt: {$ne: null, $lt: nowDate},
          $or: [
            {endedAt: {$gt: since}},
            {endedAt: null, status: 'connected'},
          ],
        },
      },
      {
        $project: {
          callerId: 1,
          secs: overlapSeconds('$connectedAt', {$ifNull: ['$endedAt', nowDate]}),
        },
      },
      {$match: {secs: {$gt: 0}}},
      {$group: {_id: '$callerId', onCall: {$sum: '$secs'}}},
    ]),
  ]);

  const online = new Map(sessionRows.map(r => [r._id, r.online]));
  const onCall = new Map(callRows.map(r => [r._id, r.onCall]));

  // Only callers that still exist and aren't deleted: their sessions must not show up.
  const existingIds = new Set(
    await Caller.distinct('id', {deletedAt: null}),
  );
  const candidateIds = [...online.keys()].filter(id => existingIds.has(id));

  const rows = [];
  for (const callerId of candidateIds) {
    const onlineSecs = online.get(callerId) || 0;
    const callSecs = Math.min(onlineSecs, onCall.get(callerId) || 0);
    const idleSecs = onlineSecs - callSecs;
    rows.push({callerId, onlineSecs, callSecs, idleSecs});
  }
  // Most idle first; ties by online time, then id for a stable page order.
  rows.sort(
    (a, b) =>
      b.idleSecs - a.idleSecs ||
      b.onlineSecs - a.onlineSecs ||
      a.callerId.localeCompare(b.callerId),
  );

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const slice = rows.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const profiles = await Caller.find({id: {$in: slice.map(r => r.callerId)}})
    .select('id name avatarUrl')
    .lean();
  const byId = new Map(profiles.map(p => [p.id, p]));
  const minutes = secs => Math.round(secs / 60);
  const avatarKeys = slice.map(r => byId.get(r.callerId)?.avatarUrl || '');
  const avatarUrls = await require('./storage.service')
    .mapAccessUrls(avatarKeys)
    .catch(() => avatarKeys);
  const connected = require('../realtime/io').getConnectedCallerIds();

  return {
    rangeDays,
    page: currentPage,
    pageSize,
    total,
    totalPages,
    callers: slice.map((r, i) => {
      const p = byId.get(r.callerId) || {};
      return {
        rank: (currentPage - 1) * pageSize + i + 1,
        id: r.callerId,
        name: p.name || 'Caller',
        avatarUrl: (avatarKeys[i] && avatarUrls[i]) || '',
        isOnline: connected.has(r.callerId),
        onlineMinutes: minutes(r.onlineSecs),
        callMinutes: minutes(r.callSecs),
        idleMinutes: minutes(r.idleSecs),
        utilizationPct:
          r.onlineSecs > 0 ? Math.round((r.callSecs / r.onlineSecs) * 100) : 0,
      };
    }),
  };
}

/** Admin Earnings page data: every scenario in rupees for the last `days` days. */
async function getAdminEarningsSummary(days) {
  return adminEarningsSummary(rangeStart(normalizeRange(days)));
}

module.exports = {
  getAdminEarningsSummary,
  getDashboardOverview,
  getIdleReceivers,
  getIdleCallers,
};
