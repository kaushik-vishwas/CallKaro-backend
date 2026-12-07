const {RtcTokenBuilder, RtcRole} = require('agora-token');
const {config} = require('../config');

/**
 * Agora RTC video provider.
 *
 * Each call maps to one Agora channel. Participants join with uid 0, so the
 * Agora SDK assigns a unique uid per device; a token built for uid 0 is valid
 * for any uid on that channel. The App Certificate is only used here to sign
 * tokens and is never sent to the client.
 */

const CHANNEL_PREFIX = 'call_';

function hasAgoraCredentials() {
  return Boolean(
    String(config.agoraAppId || '').trim() &&
      String(config.agoraAppCertificate || '').trim(),
  );
}

/**
 * auto  → Agora when AGORA_APP_ID + AGORA_APP_CERTIFICATE are set, else mock
 * mock  → always mock (local / Expo Go)
 * agora → force Agora (falls back to mock if credentials missing)
 */
function resolveVideoProvider() {
  const mode = String(config.videoCallProvider || 'auto')
    .trim()
    .toLowerCase();
  if (mode === 'mock') {
    return 'mock';
  }
  if (mode === 'agora') {
    if (!hasAgoraCredentials()) {
      console.warn(
        '[video] VIDEO_CALL_PROVIDER=agora but AGORA_APP_ID/AGORA_APP_CERTIFICATE missing — using mock',
      );
      return 'mock';
    }
    return 'agora';
  }
  return hasAgoraCredentials() ? 'agora' : 'mock';
}

function channelNameFor(callId) {
  return `${CHANNEL_PREFIX}${String(callId)}`;
}

/**
 * RTC token for the channel. Same token works for both participants; the
 * per-user identity lives in the client's own uid assignment.
 */
function createChannelToken(callId) {
  if (!hasAgoraCredentials()) {
    return null;
  }
  const ttlSeconds = Number(config.agoraTokenTtlSeconds) || 21600;
  const privilegeExpiredTs = Math.floor(Date.now() / 1000) + ttlSeconds;
  return RtcTokenBuilder.buildTokenWithUid(
    config.agoraAppId,
    config.agoraAppCertificate,
    channelNameFor(callId),
    0,
    RtcRole.PUBLISHER,
    privilegeExpiredTs,
    privilegeExpiredTs,
  );
}

function buildProviderPayload(callId) {
  const provider = resolveVideoProvider();
  if (provider !== 'agora') {
    return {
      provider: 'mock',
      mode: 'mock',
    };
  }
  return {
    provider: 'agora',
    mode: 'agora',
    appId: config.agoraAppId,
    channelName: channelNameFor(callId),
  };
}

/**
 * Attach the Agora app id, channel and a short-lived RTC token for this call.
 * Never put the App Certificate in this payload.
 */
function attachClientCredentials(publicCallRow, auth) {
  if (!publicCallRow || publicCallRow.provider !== 'agora' || !auth) {
    return publicCallRow;
  }
  if (!hasAgoraCredentials()) {
    return {
      ...publicCallRow,
      provider: 'mock',
      providerPayload: {mode: 'mock', provider: 'mock'},
    };
  }

  const userId =
    auth.role === 'receiver'
      ? String(auth.receiverId || '')
      : String(auth.userId || '');

  const callId = String(publicCallRow.id);
  return {
    ...publicCallRow,
    providerPayload: {
      ...(publicCallRow.providerPayload || {}),
      provider: 'agora',
      mode: 'agora',
      appId: config.agoraAppId,
      channelName: channelNameFor(callId),
      callId,
      uid: 0,
      userId,
      token: createChannelToken(callId),
    },
  };
}

module.exports = {
  CHANNEL_PREFIX,
  hasAgoraCredentials,
  resolveVideoProvider,
  channelNameFor,
  createChannelToken,
  buildProviderPayload,
  attachClientCredentials,
};
