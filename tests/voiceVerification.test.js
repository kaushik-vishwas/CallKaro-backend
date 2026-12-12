// Run with: node --test tests/
// Exercises the receiver onboarding voice check against mock HTTP servers.
// No real Hugging Face call is made and no database is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {config} = require('../src/config');
const voice = require('../src/services/audioVerification.service');

const TOKEN = 'hf_test_token_not_real';

/** 16 kHz mono 16-bit sine WAV of the given length. Loud and continuous, so it counts as speech. */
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

/**
 * Starts a mock endpoint. `handler(req, res, body)` decides the reply.
 * Every request is recorded so tests can check where the audio and token went.
 */
function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({method: req.method, url: req.url, headers: req.headers, bytes: body.length});
      handler(req, res, body);
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        requests,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

function json(res, status, value) {
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify(value));
}

const saved = {};
function snapshot() {
  for (const key of [
    'voiceGenderProvider',
    'hfVoiceGenderEndpointUrl',
    'hfApiToken',
    'voiceGenderServiceUrl',
    'voiceGenderTimeoutMs',
    'voiceGenderVerificationMode',
  ]) {
    saved[key] = config[key];
  }
}
function restore() {
  Object.assign(config, saved);
}

const WAV = makeWav();

test.beforeEach(() => {
  snapshot();
  config.voiceGenderProvider = 'huggingface';
  config.hfApiToken = TOKEN;
  config.voiceGenderVerificationMode = 'required';
  config.voiceGenderTimeoutMs = 5000;
});
test.afterEach(restore);

test('passes when the endpoint agrees with the declared gender', async () => {
  const mock = await startMock((req, res) =>
    json(res, 200, [
      {label: 'female', score: 0.93},
      {label: 'male', score: 0.05},
      {label: 'child', score: 0.02},
    ]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url + 'endpoint';
    const result = await voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV});
    assert.equal(result.status, 'passed');
    assert.equal(result.detectedGender, 'female');
    assert.equal(result.confidence, 0.93);
    assert.equal(result.reason, 'Voice verified.');

    // The WAV bytes and bearer token go only to the configured endpoint.
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].method, 'POST');
    assert.equal(mock.requests[0].url, '/endpoint');
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(mock.requests[0].headers['content-type'], 'audio/wav');
    assert.equal(mock.requests[0].bytes, WAV.length);
  } finally {
    await mock.close();
  }
});

test('fails when the voice sounds like the other gender', async () => {
  const mock = await startMock((req, res) =>
    json(res, 200, [
      {label: 'female', score: 0.05},
      {label: 'male', score: 0.9},
      {label: 'child', score: 0.05},
    ]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const result = await voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV});
    assert.equal(result.status, 'failed');
    assert.equal(result.detectedGender, 'male');
    assert.match(result.reason, /does not match/);
  } finally {
    await mock.close();
  }
});

test('fails when the model is not confident (child-dominant or split scores)', async () => {
  const mock = await startMock((req, res) =>
    json(res, 200, [
      {label: 'female', score: 0.3},
      {label: 'male', score: 0.2},
      {label: 'child', score: 0.5},
    ]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const result = await voice.evaluateVoice({declaredGender: 'male', audioBuffer: WAV});
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /could not confidently verify/);
  } finally {
    await mock.close();
  }
});

test('endpoint HTTP error is a service error, not a pass', async () => {
  const mock = await startMock((req, res) => json(res, 503, {error: 'loading'}));
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError && /returned 503/.test(error.message),
    );
  } finally {
    await mock.close();
  }
});

test('non-array success body is a service error', async () => {
  const mock = await startMock((req, res) => json(res, 200, {error: 'unexpected'}));
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError && /Unexpected/.test(error.message),
    );
  } finally {
    await mock.close();
  }
});

test('unknown labels are a service error', async () => {
  const mock = await startMock((req, res) =>
    json(res, 200, [{label: 'speaker_a', score: 0.9}, {label: 'speaker_b', score: 0.1}]),
  );
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError && /Unrecognised/.test(error.message),
    );
  } finally {
    await mock.close();
  }
});

test('a hung endpoint times out as a service error', async () => {
  const mock = await startMock(() => {
    // never answer
  });
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    config.voiceGenderTimeoutMs = 300;
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError && /timed out/.test(error.message),
    );
  } finally {
    await mock.close();
  }
});

test('redirects are refused so the token never leaves the endpoint', async () => {
  const mock = await startMock((req, res) => {
    res.writeHead(302, {Location: 'http://127.0.0.1:9/elsewhere'});
    res.end();
  });
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError,
    );
  } finally {
    await mock.close();
  }
});

test('no silent fallback: an unreachable endpoint never calls the local model', async () => {
  const local = await startMock((req, res) =>
    json(res, 200, [{label: 'female', score: 0.99}, {label: 'male', score: 0.01}]),
  );
  try {
    config.voiceGenderServiceUrl = local.url;
    // Port 9 on localhost has nothing listening: connection refused.
    config.hfVoiceGenderEndpointUrl = 'https://127.0.0.1:9/endpoint';
    await assert.rejects(
      voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
      error => error instanceof voice.VoiceServiceError,
    );
    assert.equal(local.requests.length, 0);
  } finally {
    await local.close();
  }
});

test('isConfigured requires a token and an https endpoint for huggingface', () => {
  config.hfVoiceGenderEndpointUrl = 'https://endpoint.example.test/';
  assert.equal(voice.isConfigured(), true);

  config.hfVoiceGenderEndpointUrl = 'http://endpoint.example.test/';
  assert.equal(voice.isConfigured(), false, 'plain http would send audio and token unencrypted');

  config.hfVoiceGenderEndpointUrl = '';
  assert.equal(voice.isConfigured(), false);

  config.hfVoiceGenderEndpointUrl = 'https://endpoint.example.test/';
  config.hfApiToken = '';
  assert.equal(voice.isConfigured(), false);
});

test('unknown provider is not configured and is refused, never defaulted', async () => {
  config.voiceGenderProvider = 'hf-typo';
  config.hfVoiceGenderEndpointUrl = 'https://endpoint.example.test/';
  assert.equal(voice.isConfigured(), false);
  await assert.rejects(
    voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV}),
    error => error instanceof voice.VoiceServiceError && /Unknown VOICE_GENDER_PROVIDER/.test(error.message),
  );
});

test('local provider still works for development', async () => {
  const local = await startMock((req, res) =>
    json(res, 200, [{label: 'female', score: 0.9}, {label: 'male', score: 0.1}]),
  );
  try {
    config.voiceGenderProvider = 'local';
    config.voiceGenderServiceUrl = local.url;
    const result = await voice.evaluateVoice({declaredGender: 'female', audioBuffer: WAV});
    assert.equal(result.status, 'passed');
    assert.equal(local.requests[0].headers.authorization, undefined);
  } finally {
    await local.close();
  }
});

test('speech checks still reject silence before any endpoint call', async () => {
  const mock = await startMock((req, res) => json(res, 200, []));
  try {
    config.hfVoiceGenderEndpointUrl = mock.url;
    const silent = Buffer.from(WAV);
    for (let i = 44; i < silent.length; i += 2) silent.writeInt16LE(0, i);
    const result = await voice.evaluateVoice({declaredGender: 'female', audioBuffer: silent});
    assert.equal(result.status, 'failed');
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
  }
});
