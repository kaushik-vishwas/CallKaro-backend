const mongoose = require('mongoose');

/**
 * One row per (app, device). Used to count first-time Caller app installs
 * from Google Play. `deviceKey` is a SHA-256 hash computed on-device from
 * ANDROID_ID, which survives reinstalls — the unique index is what
 * guarantees a device is never counted twice.
 */
const appInstallSchema = new mongoose.Schema(
  {
    app: {type: String, enum: ['caller'], required: true},
    deviceKey: {type: String, required: true},
    packageName: {type: String, required: true},
    source: {
      type: String,
      enum: ['play_store', 'other'],
      required: true,
      index: true,
    },
    installerPackageName: {type: String, default: null},
    initiatingPackageName: {type: String, default: null},
    // Device-reported time of the first install (PackageInfo.firstInstallTime).
    firstInstallTime: {type: Date, default: null},
    // When the first Play Store install was recorded (counted in this window).
    playInstalledAt: {type: Date, default: null, index: true},
    appVersion: {type: String, default: null},
    sdkInt: {type: Number, default: null},
    lastReportedAt: {type: Date},
    reportCount: {type: Number},
  },
  {timestamps: true, collection: 'app_installs'},
);

appInstallSchema.index({app: 1, deviceKey: 1}, {unique: true});

module.exports =
  mongoose.models.AppInstall || mongoose.model('AppInstall', appInstallSchema);
