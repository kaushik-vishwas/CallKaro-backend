/**
 * Receiver onboarding audio check.
 *  1. The uploaded WAV must be readable, at least AUDIO_MIN_SECONDS long, and contain real speech
 *     (silent or near-silent audio is rejected).
 *  2. A Hugging Face gender classifier must agree with the gender entered in the form.
 *
 * Audio is analysed in memory and never stored; only the result is saved on the receiver.
 */

const {config} = require('../config');

const FRAME_MS = 30;

/** Error for infrastructure problems (missing token, HF down). Callers return 503. */
class VoiceServiceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

/** Parse a 16-bit PCM WAV buffer into mono Float32 samples in [-1, 1]. */
function parseWav(buffer) {
  if (
    !buffer ||
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return {error: 'Audio must be a WAV file.'};
  }

  let offset = 12;
  let fmt = null;
  let dataStart = -1;
  let dataLength = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === 'fmt ') {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (chunkId === 'data') {
      dataStart = body;
      dataLength = Math.min(chunkSize, buffer.length - body);
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (!fmt || dataStart < 0) {
    return {error: 'Audio file is missing its format data.'};
  }
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1) {
    return {error: 'Audio must be 16-bit PCM WAV.'};
  }

  const bytesPerFrame = 2 * fmt.channels;
  const frames = Math.floor(dataLength / bytesPerFrame);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c += 1) {
      sum += buffer.readInt16LE(dataStart + i * bytesPerFrame + c * 2);
    }
    samples[i] = sum / fmt.channels / 32768;
  }
  return {samples, sampleRate: fmt.sampleRate};
}

/** Duration plus the share of 30 ms frames loud enough to be speech. */
function analyzeSpeech(samples, sampleRate) {
  const durationSeconds = samples.length / sampleRate;
  const frameLength = Math.max(1, Math.floor((sampleRate * FRAME_MS) / 1000));
  let voiced = 0;
  let total = 0;
  for (let start = 0; start + frameLength <= samples.length; start += frameLength) {
    let sumSquares = 0;
    for (let i = start; i < start + frameLength; i += 1) {
      sumSquares += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumSquares / frameLength);
    total += 1;
    if (rms >= config.audioSilenceRms) voiced += 1;
  }
  return {
    durationSeconds: Number(durationSeconds.toFixed(2)),
    voicedRatio: total ? Number((voiced / total).toFixed(3)) : 0,
  };
}

/**
 * Map a model label to 'female' | 'male' | null.
 * alefiury/wav2vec2-...-gender-recognition-librispeech uses female=0, male=1; if the
 * model returns generic LABEL_0 / LABEL_1 names we map them with that same index order.
 */
function toGender(label) {
  const value = String(label || '').toLowerCase().trim();
  if (value === 'label_0') return 'female';
  if (value === 'label_1') return 'male';
  if (/female|woman|^f$/.test(value)) return 'female';
  if (/\bmale\b|^man$|^m$/.test(value)) return 'male';
  return null;
}

/**
 * Where the classifier runs. Exactly one provider is used; there is no fallback between them.
 *  - 'huggingface': our dedicated Hugging Face Inference Endpoint (HF_VOICE_GENDER_ENDPOINT_URL),
 *    authenticated with HF_API_TOKEN. Nothing is installed on this server.
 *  - 'local': the voice-service process at VOICE_GENDER_SERVICE_URL (development only).
 */
function classifierTarget() {
  if (config.voiceGenderProvider === 'huggingface') {
    return {
      url: config.hfVoiceGenderEndpointUrl,
      headers: {Authorization: `Bearer ${config.hfApiToken}`},
    };
  }
  if (config.voiceGenderProvider === 'local') {
    return {url: config.voiceGenderServiceUrl, headers: {}};
  }
  throw new VoiceServiceError(
    `Unknown VOICE_GENDER_PROVIDER "${config.voiceGenderProvider}".`,
  );
}

/** Send the WAV bytes to the classifier and return [{label, score}] (with a timeout). */
async function classifyGender(wavBuffer) {
  const target = classifierTarget();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.voiceGenderTimeoutMs);
  let response;
  try {
    response = await fetch(target.url, {
      method: 'POST',
      headers: {'Content-Type': 'audio/wav', ...target.headers},
      body: wavBuffer,
      signal: controller.signal,
      // Never follow redirects: the Authorization header must only reach the configured endpoint.
      redirect: 'error',
    });
  } catch (error) {
    clearTimeout(timer);
    const reason = error.name === 'AbortError' ? 'timed out' : error.cause?.code || error.message;
    throw new VoiceServiceError(`Voice service request failed: ${reason}`);
  }

  // Keep the timeout running while the body is read, so a stalled body can't hang the request.
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new VoiceServiceError(
      `Hugging Face returned ${response.status}: ${JSON.stringify(body)}`,
    );
  }
  if (!Array.isArray(body)) {
    throw new VoiceServiceError('Unexpected Hugging Face response.');
  }
  return body.map(item => ({
    label: String(item?.label || ''),
    score: Number(item?.score) || 0,
  }));
}

/**
 * Decide pass / fail / manual_review for one uploaded recording.
 * Returns {status, reason, durationSeconds, voicedRatio, detectedGender?, confidence?, declaredGender}.
 */
async function evaluateVoice({declaredGender, audioBuffer}) {
  const declared = String(declaredGender || '').toLowerCase();
  const parsed = parseWav(audioBuffer);
  if (parsed.error) {
    return {status: 'failed', declaredGender: declared, reason: parsed.error};
  }

  const {durationSeconds, voicedRatio} = analyzeSpeech(parsed.samples, parsed.sampleRate);
  const base = {declaredGender: declared, durationSeconds, voicedRatio};

  if (durationSeconds < config.audioMinSeconds) {
    return {
      ...base,
      status: 'failed',
      reason: `Your recording is ${durationSeconds.toFixed(1)} seconds. Please read the paragraph aloud for at least ${config.audioMinSeconds} seconds.`,
    };
  }
  if (voicedRatio < config.audioMinVoicedRatio) {
    return {
      ...base,
      status: 'failed',
      reason:
        'We could not hear your voice; the recording looks silent. Read the paragraph aloud, close to the microphone, and try again.',
    };
  }

  // Only male/female can be matched. Other declared genders go to manual review.
  if (declared !== 'male' && declared !== 'female') {
    return {
      ...base,
      status: 'manual_review',
      reason: 'Your gender could not be matched automatically. Your profile will be reviewed manually.',
    };
  }

  if (config.voiceGenderVerificationMode === 'off') {
    return {
      ...base,
      status: 'passed',
      reason: 'Voice gender check is turned off on this server.',
    };
  }

  const predictions = await classifyGender(audioBuffer);
  const best = predictions
    .map(p => ({gender: toGender(p.label), score: p.score}))
    .filter(p => p.gender)
    .sort((a, b) => b.score - a.score)[0];

  if (!best) {
    throw new VoiceServiceError(
      `Unrecognised model labels: ${JSON.stringify(predictions)}`,
    );
  }

  if (best.score < config.voiceGenderMinConfidence) {
    return {
      ...base,
      status: 'failed',
      detectedGender: best.gender,
      confidence: Number(best.score.toFixed(3)),
      reason:
        'We could not confidently verify your voice. Read the paragraph again in a clear, natural voice.',
    };
  }

  if (best.gender !== declared) {
    return {
      ...base,
      status: 'failed',
      detectedGender: best.gender,
      confidence: Number(best.score.toFixed(3)),
      reason:
        'Your voice does not match your profile. Please record again.',
    };
  }

  return {
    ...base,
    status: 'passed',
    detectedGender: best.gender,
    confidence: Number(best.score.toFixed(3)),
    reason: 'Voice verified.',
  };
}

/** True only when the selected provider has everything it needs. Never falls back to another provider. */
function isConfigured() {
  if (config.voiceGenderProvider === 'huggingface') {
    return Boolean(
      config.hfApiToken &&
        /^https:\/\/[^\s/]+\S*$/.test(config.hfVoiceGenderEndpointUrl),
    );
  }
  if (config.voiceGenderProvider === 'local') {
    return Boolean(config.voiceGenderServiceUrl);
  }
  return false;
}

module.exports = {
  VoiceServiceError,
  isConfigured,
  parseWav,
  analyzeSpeech,
  toGender,
  evaluateVoice,
};
