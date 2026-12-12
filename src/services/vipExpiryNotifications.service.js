/**
 * Subscription expiry notices for callers.
 *
 * - "VIP ends soon": sent once, when the subscription has less than 24h left.
 * - "VIP expired": sent once, shortly after it ends.
 *
 * Each notice is recorded on the caller (vipExpiringNoticeFor / vipExpiredNoticeFor),
 * keyed by the expiry time, so a renewal gets its own notices and nothing repeats.
 * Only expiries from the last 24h are considered, so a deploy doesn't message
 * everyone who lapsed long ago.
 */
const Caller = require('../models/Caller');
const notificationService = require('./notification.service');
const {getVipPlan} = require('./vipPlans.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;

function sameInstant(a, b) {
  if (!a || !b) return false;
  return new Date(a).getTime() === new Date(b).getTime();
}

function planTitle(planId) {
  return getVipPlan(planId)?.title || 'VIP';
}

async function runVipExpiryNotices(now = new Date()) {
  let sent = 0;

  const expiring = await Caller.find({
    vipExpiresAt: {$gt: now, $lte: new Date(now.getTime() + DAY_MS)},
  })
    .limit(BATCH)
    .lean();
  for (const caller of expiring) {
    if (sameInstant(caller.vipExpiringNoticeFor, caller.vipExpiresAt)) continue;
    await notificationService.createForCaller({
      callerId: caller.id,
      type: 'vip_expiring',
      title: 'VIP ends soon',
      body: `Your ${planTitle(caller.vipPlan)} ends in less than 24 hours. Renew to keep your benefits.`,
      data: {plan: caller.vipPlan, expiresAt: caller.vipExpiresAt},
      pushKey: `expiring:${new Date(caller.vipExpiresAt).toISOString()}`,
    });
    await Caller.updateOne(
      {id: caller.id},
      {$set: {vipExpiringNoticeFor: caller.vipExpiresAt}},
    );
    sent += 1;
  }

  const expired = await Caller.find({
    vipExpiresAt: {$gt: new Date(now.getTime() - DAY_MS), $lte: now},
  })
    .limit(BATCH)
    .lean();
  for (const caller of expired) {
    if (sameInstant(caller.vipExpiredNoticeFor, caller.vipExpiresAt)) continue;
    await notificationService.createForCaller({
      callerId: caller.id,
      type: 'vip_expired',
      title: 'VIP expired',
      body: `Your ${planTitle(caller.vipPlan)} has ended. Renew to get your benefits back.`,
      data: {plan: caller.vipPlan, expiresAt: caller.vipExpiresAt},
      pushKey: `expired:${new Date(caller.vipExpiresAt).toISOString()}`,
    });
    await Caller.updateOne(
      {id: caller.id},
      {$set: {vipExpiredNoticeFor: caller.vipExpiresAt}},
    );
    sent += 1;
  }

  return sent;
}

module.exports = {runVipExpiryNotices};
