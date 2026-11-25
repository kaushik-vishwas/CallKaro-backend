# CallKaro voice gender service

Local, free voice-gender classifier used by the receiver onboarding audio check.
It runs the open-source model `alefiury/wav2vec2-large-xlsr-53-gender-recognition-librispeech`
on this machine (CPU). No Hugging Face token and no per-call cost.

## Setup (Windows)

```powershell
cd CallKaro-backend\voice-service
py -3 -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
```

The first start downloads the model weights (about 1.2 GB) into the Hugging Face cache.

## Run

```powershell
.\.venv\Scripts\python -m uvicorn app:app --host 127.0.0.1 --port 8001
```

Check it is up: open http://127.0.0.1:8001/health

The backend reads `VOICE_GENDER_SERVICE_URL` (default `http://127.0.0.1:8001/classify`).

## Requirements

- Python 3.10+
- About 2 GB RAM free while the model is loaded
- Audio must be 16 kHz, 16-bit PCM WAV (the onboarding app sends this format)
