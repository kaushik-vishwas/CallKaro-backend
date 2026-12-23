const http = require('http');
const os = require('os');
const {createApp} = require('./app');
const {config} = require('./config');
const {connectMongo} = require('./db/connect');
const {ensureDemoAdmin} = require('./bootstrap/ensureDemoAdmin');
const {attachChatSocket} = require('./realtime/socket');

function listLanIpv4() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      const family = net.family === 4 || net.family === 'IPv4';
      if (family && !net.internal && net.address) {
        out.push(net.address);
      }
    }
  }
  return out;
}

async function start() {
  await connectMongo();
  await require('./services/adminRechargePacks.service').seedDefaultPacks();
  await require('./services/rechargeOffer.service').seedDefaults();
  await require('./services/gift.service').seedDefaultGifts();
  const callRates = require('./services/callRates.service');
  await callRates.seedCallRates();
  await callRates.refreshCallRates();
  // Keep other instances in sync with admin edits.
  setInterval(() => {
    callRates.refreshCallRates().catch(() => undefined);
  }, 60_000).unref();
  const coinValue = require('./services/coinValue.service');
  await coinValue.seedCoinValue();
  await coinValue.refreshCoinValue();
  setInterval(() => {
    coinValue.refreshCoinValue().catch(() => undefined);
  }, 60_000).unref();
  const platformSettings = require('./services/platformSettings.service');
  await platformSettings.seedPlatformSettings();
  await platformSettings.refreshPlatformSettings();
  setInterval(() => {
    platformSettings.refreshPlatformSettings().catch(() => undefined);
  }, 60_000).unref();
  const callSplit = require('./services/callSplit.service');
  await callSplit.seedCallSplit();
  await callSplit.refreshCallSplit();
  setInterval(() => {
    callSplit.refreshCallSplit().catch(() => undefined);
  }, 60_000).unref();
  const vipPlans = require('./services/vipPlans.service');
  await vipPlans.seedVipPlans();
  await vipPlans.refreshVipPlans();
  setInterval(() => {
    vipPlans.refreshVipPlans().catch(() => undefined);
  }, 60_000).unref();
  // Subscription "ending soon" / "expired" notices for callers.
  const vipExpiry = require('./services/vipExpiryNotifications.service');
  setInterval(() => {
    vipExpiry.runVipExpiryNotices().catch(err =>
      console.error('[vipExpiryNotices]', err?.message || err),
    );
  }, 10 * 60_000).unref();
  // Daily connection push notifications: plan, send, receipts, attribution.
  const pushNotifications = require('./services/pushNotification.service');
  setInterval(() => {
    pushNotifications.tick().catch(err =>
      console.error('[pushNotifications.tick]', err?.message || err),
    );
  }, 60_000).unref();
  // Caller event pushes (followed online, chat, calls, wallet, VIP, offers). Short interval
  // so chat grouping and the 2-minute online check stay responsive.
  setInterval(() => {
    pushNotifications.dispatchCallerEvents().catch(err =>
      console.error('[callerEvents.dispatch]', err?.message || err),
    );
  }, 15_000).unref();
  // Receivers whose app stopped pinging (killed, no network) go offline after 5 minutes.
  const receiverPresence = require('./services/receiver.service');
  setInterval(() => {
    receiverPresence.markStaleReceiversOffline().catch(err =>
      console.error('[receiverPresence.sweep]', err?.message || err),
    );
  }, 60_000).unref();
  // Carries out receiver account deletions after their 72-hour window.
  const receiverAccountDeletion = require('./services/receiverAccountDeletion.service');
  setInterval(() => {
    receiverAccountDeletion.finalizeDueDeletions().catch(err =>
      console.error('[receiverAccountDeletion]', err?.message || err),
    );
  }, 5 * 60_000).unref();
  // Weekly targets: credits each eligible reward once, after its window ends.
  const weeklyTarget = require('./services/weeklyTarget.service');
  setInterval(() => {
    weeklyTarget.settleDueTargets().catch(err =>
      console.error('[weeklyTarget.settle]', err?.message || err),
    );
  }, 10 * 60_000).unref();
  // Releases withdrawal holds once their waiting period has passed.
  const withdrawalRules = require('./services/withdrawalRules.service');
  setInterval(() => {
    withdrawalRules.releaseDueHolds().catch(err =>
      console.error('[withdrawalRules.release]', err?.message || err),
    );
  }, 60_000).unref();
  await ensureDemoAdmin();
  try {
    const earningsService = require('./services/earnings.service');
    await earningsService.migrateLegacyReceiverInrSplit();
  } catch (error) {
    console.error('[earnings] legacy split migration failed:', error.message || error);
  }

  const app = createApp();
  const server = http.createServer(app);
  attachChatSocket(server, app);

  // 0.0.0.0 = accept connections from every LAN device (phones, tablets, etc.)
  const host = config.host || '0.0.0.0';
  server.listen(config.port, host, () => {
    // Auto-offline for receivers is off by default: a receiver stays online until she turns
    // the switch off herself. Set RECEIVER_AUTO_OFFLINE=true to bring back the stale-connection sweep.
    if (String(process.env.RECEIVER_AUTO_OFFLINE || '').toLowerCase() === 'true') {
      require('./services/receiverPresenceSweep.service').start();
    }
    const lan = listLanIpv4();
    console.log('');
    console.log('Callkaro backend running (MongoDB)');
    console.log(`  Bind:    ${host}:${config.port} (all interfaces)`);
    console.log(`  Local:   http://localhost:${config.port}/api`);
    for (const ip of lan) {
      console.log(`  LAN:     http://${ip}:${config.port}/api`);
      console.log(`  Health:  http://${ip}:${config.port}/api/health`);
      console.log(`  Socket:  ws://${ip}:${config.port}`);
    }
    if (!lan.length) {
      console.log('  LAN:     (no IPv4 LAN address found)');
    }
    console.log(`  OTP:     ${config.devOtp}`);
    console.log(
      `  S3:      ${config.s3Bucket ? `${config.s3Bucket} (${config.s3Region})` : 'not configured'}`,
    );
    console.log('');
    console.log(
      'If phones get "Request timed out", run scripts/allow-lan-firewall.ps1 as Administrator.',
    );
    console.log('');
  });
}

start().catch(error => {
  console.error('Failed to start backend:', error.message);
  process.exit(1);
});
