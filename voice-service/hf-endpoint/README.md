# Voice gender check on a Hugging Face Inference Endpoint

Production runs `audeering/wav2vec2-large-robust-24-ft-age-gender` on a **dedicated Hugging Face
Inference Endpoint**. The 1.2 GB model is never installed on EC2. The backend sends the recorded WAV
to the endpoint and reads back `[{label, score}]`, the same format as the local voice-service.

## Why a dedicated endpoint

Checked on this project's token:

- The serverless router (`router.huggingface.co/hf-inference`) returns
  `Model not supported by provider hf-inference` for this model, so it cannot be used.
- The model has a custom architecture (age regression plus a 3-way gender head). It runs
  only with the model card's code, which `handler.py` reproduces.

## 1. Create the endpoint (Hugging Face console, one time)

1. New Endpoint, repository `audeering/wav2vec2-large-robust-24-ft-age-gender`.
2. Use a custom handler: upload `handler.py` and `requirements.txt` from this folder
   (or point the endpoint at a repo containing them).
3. Task: custom. Instance: a small GPU (or CPU) instance, in an EU/Asia region close to EC2.
4. Min replicas: **1** (avoids a cold start on the first receiver's upload). Scale to zero only if
   timeouts are acceptable.
5. Security: **Protected**. Only a token with access to the endpoint can call it.
6. Copy the endpoint URL. It must start with `https://`.

## 2. Configure the backend (EC2, PM2 environment)

Set these on the backend process (`.env` for local, PM2 `env` / ecosystem file for EC2, then
`pm2 restart callkaro-backend --update-env`):

```
VOICE_GENDER_PROVIDER=huggingface
HF_VOICE_GENDER_ENDPOINT_URL=https://<your-endpoint>.endpoints.huggingface.cloud
HF_API_TOKEN=<token that can call the endpoint>
VOICE_GENDER_VERIFICATION_MODE=required
RECEIVER_VOICE_GENDER_VERIFICATION_MODE=required
VOICE_GENDER_TIMEOUT_MS=120000
```

Do not put `HF_API_TOKEN` in git, in logs, or in the admin UI. Only the server reads it.
Nothing in `voice-service/` needs to be installed on EC2 when `VOICE_GENDER_PROVIDER=huggingface`.

## Behaviour (fails closed)

| Situation | Result for the receiver |
|---|---|
| Endpoint answers, gender matches, confident | `passed` |
| Endpoint answers, gender differs or low confidence | `failed` (record again) |
| Endpoint URL or token missing, or URL not https | 503, "not set up yet", nothing saved |
| Endpoint error, timeout, redirect, or bad body | 503, "temporarily unavailable", nothing saved |

There is no fallback to the local model. Unknown `VOICE_GENDER_PROVIDER` values are refused.

## Output contract

Request: `POST <endpoint>`, `Content-Type: audio/wav`, body = 16 kHz, 16-bit PCM WAV,
`Authorization: Bearer <token>`.

Response (200): `[{"label":"female","score":0.94},{"label":"male","score":0.04},{"label":"child","score":0.02}]`

Errors are HTTP errors (the handler raises), never a 200 with an error object.

## Licence

The model card lists **CC-BY-NC-SA-4.0 (non-commercial)**. Confirm with legal that using it inside
the CallKaro product is allowed before going live. Hugging Face hosting does not change the licence.

## Not verified here

`handler.py` is checked for syntax and matches the model card's architecture and `config.json`
label order (0 = female, 1 = male, 2 = child). It has **not** been run against the real model,
because that needs the 1.2 GB download and a GPU/CPU run. The first deploy should be tested with a
known male and female recording before real receivers use it.
