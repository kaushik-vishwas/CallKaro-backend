// Run with: node --test tests/onboardingAudioFlow.test.js
// End-to-end HTTP test of the receiver onboarding audio step:
//   multipart WAV upload -> receiver router -> controller -> service -> voice check -> response.
// Only the database lookup is stubbed (no MongoDB connection). The voice endpoint is a local mock.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const {config} = require('../src/config');
const Receiver = require('../src/models/Receiver');
const voice = require('../src/services/audioVerification.service');
const receiverRouter = require('../src/modules/receiver/receiver.routes');

// The local mock is plain HTTP, and production refuses non-https endpoints (covered by
// tests/voiceVerification.test.js). Here isConfigured is forced true so the rest of the
// real path (route, controller, service, classifier request and response) still runs.
const realIsConfigured = voice.isConfigured;

const TOKEN = 'hf_test_token_not_real';
const ONBOARD_TOKEN = 'onboard-test-token';

function makeWav(seconds = 12) {
  const sr = 16000;
  const n = sr * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 180 * i) / sr)), 44 + i * 2);
  }
  return buf;
}

function startServer(app) {
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/api/receiver`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      requests.push({headers: req.headers, bytes: Buffer.concat(chunks).length});
      handler(res);
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/endpoint`,
        requests,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

function replyJson(res, status, value) {
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify(value));
}

/** A receiver document in the state the audio step expects. Records saves. */
function fakeReceiver(overrides = {}) {
  const doc = {
    onboardingToken: ONBOARD_TOKEN,
    status: 'pending_onboarding',
    gender: 'female',
    kyc: {videoUrl: 'uploads/kyc/video.mp4'},
    audioVerification: null,
    saves: 0,
    async save() {
      this.saves += 1;
      return this;
    },
    ...overrides,
  };
  return doc;
}

const snapshotKeys = [
  'voiceGenderProvider',
  'hfVoiceGenderEndpointUrl',
  'hfApiToken',
  'voiceGenderServiceUrl',
  'voiceGenderTimeoutMs',
  'voiceGenderVerificationMode',
  'onboardingVoiceBypass',
];
const saved = {};
let originalFindOne;
let app;
let server;
let doc;

test.before(async () => {
  for (const key of snapshotKeys) saved[key] = config[key];
  originalFindOne = Receiver.findOne;
  // Same as the real check, except an empty endpoint URL/token is "not configured" and any
  // non-empty URL is accepted (see the note above about https).
  voice.isConfigured = () =>
    config.voiceGenderProvider === 'huggingface'
      ? Boolean(config.hfApiToken && config.hfVoiceGenderEndpointUrl)
      : realIsConfigured();
  app = express();
  app.use('/api/receiver', receiverRouter);
  server = await startServer(app);
});

test.after(async () => {
  Receiver.findOne = originalFindOne;
  voice.isConfigured = realIsConfigured;
  Object.assign(config, saved);
  await server.close();
});

test.beforeEach(() => {
  config.voiceGenderProvider = 'huggingface';
  config.hfApiToken = TOKEN;
  config.voiceGenderVerificationMode = 'required';
  config.voiceGenderTimeoutMs = 5000;
  config.onboardingVoiceBypass = false;
  doc = fakeReceiver();
  Receiver.findOne = async query => (query.onboardingToken === ONBOARD_TOKEN ? doc : null);
});

async function uploadAudio(wav = makeWav()) {
  const form = new FormData();
  form.append('file', new Blob([wav], {type: 'audio/wav'}), 'voice-verification.wav');
  const response = await fetch(`${server.base}/onboard/${ONBOARD_TOKEN}/audio-verify`, {
    method: 'POST',
    body: form,
  });
  const payload = await response.json();
  return {status: response.status, payload};
}

test('full flow: a matching voice passes and the result is saved on the receiver', async () => {
  const mock = await startMock(res =>
    replyJson(res, 200, [
      {label: 'female', score: 0.94},
      {label: 'male', score: 0.04},
      {label: 'child', score: 0.02},
    ]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const {status, payload} = await uploadAudio();

    assert.equal(status, 200);
    assert.equal(payload.success, true);
    assert.equal(payload.message, 'Voice verified');
    assert.equal(payload.data.audioVerification.status, 'passed');
    assert.equal(payload.data.audioVerification.detectedGender, 'female');
    assert.equal(payload.data.audioVerification.confidence, 0.94);
    assert.ok(payload.data.audioVerification.durationSeconds >= 10);

    assert.equal(doc.saves, 1);
    assert.equal(doc.audioVerification.status, 'passed');
    assert.ok(doc.audioVerification.checkedAt instanceof Date);

    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.ok(mock.requests[0].bytes > 100000, 'the full WAV body is sent');
  } finally {
    await mock.close();
  }
});

test('full flow: a mismatched voice is saved as failed, so submit stays blocked', async () => {
  const mock = await startMock(res =>
    replyJson(res, 200, [
      {label: 'female', score: 0.03},
      {label: 'male', score: 0.95},
      {label: 'child', score: 0.02},
    ]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const {status, payload} = await uploadAudio();

    assert.equal(status, 200);
    assert.equal(payload.data.audioVerification.status, 'failed');
    assert.match(payload.data.audioVerification.reason, /does not match/);
    assert.equal(doc.audioVerification.status, 'failed');
  } finally {
    await mock.close();
  }
});

test('full flow: endpoint outage returns 503 and never saves a pass', async () => {
  const mock = await startMock(res => replyJson(res, 503, {error: 'overloaded'}));
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const {status, payload} = await uploadAudio();

    assert.equal(status, 503);
    assert.equal(payload.success, false);
    assert.equal(
      payload.message,
      'Voice verification is temporarily unavailable. Please try again in a moment.',
    );
    assert.equal(doc.saves, 0);
    assert.equal(doc.audioVerification, null);
  } finally {
    await mock.close();
  }
});

test('full flow: missing endpoint configuration returns 503 with no local fallback', async () => {
  config.hfVoiceGenderEndpointUrl = '';
  const {status, payload} = await uploadAudio();

  assert.equal(status, 503);
  assert.equal(
    payload.message,
    'Voice verification is not set up on the server yet. Please try again later.',
  );
  assert.equal(doc.saves, 0);
});

test('full flow: a silent recording is rejected before any endpoint call', async () => {
  const mock = await startMock(res => replyJson(res, 200, []));
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const silent = makeWav();
    for (let i = 44; i < silent.length; i += 2) silent.writeInt16LE(0, i);
    const {status, payload} = await uploadAudio(silent);

    assert.equal(status, 200);
    assert.equal(payload.data.audioVerification.status, 'failed');
    assert.match(payload.data.audioVerification.reason, /could not hear your voice/);
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
  }
});

test('full flow: a non-WAV upload is rejected by the route', async () => {
  const form = new FormData();
  form.append('file', new Blob(['not audio'], {type: 'audio/mpeg'}), 'voice.mp3');
  const response = await fetch(`${server.base}/onboard/${ONBOARD_TOKEN}/audio-verify`, {
    method: 'POST',
    body: form,
  });
  const payload = await response.json();
  assert.equal(response.status, 400);
  assert.equal(payload.success, false);
  assert.equal(doc.saves, 0);
});
