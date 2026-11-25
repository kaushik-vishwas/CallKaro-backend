const AppInstall = require('../models/AppInstall');

const CALLER_PACKAGE = 'com.callkaro.frontend';
const PLAY_STORE_INSTALLER = 'com.android.vending';
const DEVICE_KEY_RE = /^[a-f0-9]{64}$/;

function str(value, max = 200) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v ? v.slice(0, max) : null;
}

/**
 * Validates an install report. Returns {error} or {doc}.
 * Only the Caller app package is accepted — the Receiver app
 * (com.callkaro.receiver, direct APK) is rejected outright.
 */
function parseReport(body = {}) {
  if (body.app !== 'caller') return {error: 'Unsupported app.'};
  if (body.packageName !== CALLER_PACKAGE) {
    return {error: 'Unsupported package.'};
  }
  const deviceKey = str(body.deviceKey, 64);
  if (!deviceKey || !DEVICE_KEY_RE.test(deviceKey)) {
    return {error: 'Invalid device key.'};
  }

  const installerPackageName = str(body.installerPackageName);
  const initiatingPackageName = str(body.initiatingPackageName);
  // Android 11+ also reports who initiated the install; when present it
  // must be Play too (stops `adb install -i com.android.vending` spoofing).
  const isPlay =
    installerPackageName === PLAY_STORE_INSTALLER &&
    (initiatingPackageName === null ||
      initiatingPackageName === PLAY_STORE_INSTALLER);

  const ts = Number(body.firstInstallTime);
  const firstInstallTime =
    Number.isFinite(ts) && ts > 0 && ts <= Date.now() + 86_400_000
      ? new Date(ts)
      : null;
  const sdk = Number(body.sdkInt);

  return {
    doc: {
      app: 'caller',
      deviceKey,
      packageName: CALLER_PACKAGE,
      source: isPlay ? 'play_store' : 'other',
      installerPackageName,
      initiatingPackageName,
      firstInstallTime,
      appVersion: str(body.appVersion, 40),
      sdkInt: Number.isInteger(sdk) ? sdk : null,
    },
  };
}

/**
 * Idempotent: first report for a device inserts; later reports only bump
 * lastReportedAt. A device that was first seen as a sideload and later
 * installs from Play is upgraded (counted once, at that moment).
 * @returns {{counted: boolean, source: string}}
 */
async function recordInstall(doc) {
  const now = new Date();
  const filter = {app: doc.app, deviceKey: doc.deviceKey};

  let res;
  try {
    res = await AppInstall.updateOne(
      filter,
      {
        $setOnInsert: {
          ...doc,
          playInstalledAt: doc.source === 'play_store' ? now : null,
        },
        $set: {lastReportedAt: now},
        $inc: {reportCount: 1},
      },
      {upsert: true},
    );
  } catch (err) {
    // Two concurrent first reports from one device: the loser just
    // falls through to the "existing" path.
    if (err?.code !== 11000) throw err;
    res = {upsertedCount: 0};
  }

  if (res.upsertedCount === 1) {
    return {counted: doc.source === 'play_store', source: doc.source};
  }

  if (doc.source === 'play_store') {
    const upgraded = await AppInstall.updateOne(
      {...filter, source: 'other'},
      {
        $set: {
          source: 'play_store',
          playInstalledAt: now,
          installerPackageName: doc.installerPackageName,
          initiatingPackageName: doc.initiatingPackageName,
          appVersion: doc.appVersion,
        },
      },
    );
    if (upgraded.modifiedCount === 1) {
      return {counted: true, source: 'play_store'};
    }
  }
  return {counted: false, source: doc.source};
}

function playInstallFilter(since) {
  return {
    app: 'caller',
    source: 'play_store',
    ...(since ? {playInstalledAt: {$gte: since}} : {}),
  };
}

async function countPlayStoreInstalls(since) {
  return AppInstall.countDocuments(playInstallFilter(since));
}

module.exports = {
  parseReport,
  recordInstall,
  countPlayStoreInstalls,
  CALLER_PACKAGE,
  PLAY_STORE_INSTALLER,
};
