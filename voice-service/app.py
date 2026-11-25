"""
Local voice gender classifier for CallKaro receiver onboarding.

Runs a free, open-source Hugging Face model on this machine (CPU). No external API,
no token, no per-request cost. The Node backend calls POST /classify.

Start:  uvicorn app:app --host 127.0.0.1 --port 8001
"""

import io
import os
import wave

import numpy as np
import torch
from fastapi import FastAPI, HTTPException, Request
from transformers import AutoFeatureExtractor, AutoModelForAudioClassification

MODEL_ID = os.getenv(
    "VOICE_GENDER_MODEL_ID",
    "alefiury/wav2vec2-large-xlsr-53-gender-recognition-librispeech",
)
SAMPLE_RATE = 16000
MAX_SECONDS = 120

app = FastAPI(title="CallKaro voice gender service")

# Load once at startup; the first load downloads the model weights (cached afterwards).
extractor = AutoFeatureExtractor.from_pretrained(MODEL_ID)
model = AutoModelForAudioClassification.from_pretrained(MODEL_ID)
model.eval()
torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))


def read_wav_mono_16k(data: bytes) -> np.ndarray:
    """Decode a 16-bit PCM, 16 kHz WAV into mono float samples in [-1, 1]."""
    try:
        with wave.open(io.BytesIO(data), "rb") as wav:
            if wav.getsampwidth() != 2:
                raise ValueError("Audio must be 16-bit PCM WAV.")
            if wav.getframerate() != SAMPLE_RATE:
                raise ValueError("Audio must be 16 kHz.")
            channels = wav.getnchannels()
            frames = wav.readframes(wav.getnframes())
    except wave.Error as error:
        raise ValueError(f"Not a readable WAV file: {error}") from error

    samples = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_ID, "labels": model.config.id2label}


@app.post("/classify")
async def classify(request: Request):
    body = await request.body()
    try:
        samples = read_wav_mono_16k(body)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))

    if len(samples) == 0:
        raise HTTPException(status_code=400, detail="Audio is empty.")
    if len(samples) > MAX_SECONDS * SAMPLE_RATE:
        raise HTTPException(status_code=400, detail="Audio is too long.")

    inputs = extractor(samples, sampling_rate=SAMPLE_RATE, return_tensors="pt")
    with torch.no_grad():
        logits = model(**inputs).logits[0]
    probabilities = torch.softmax(logits, dim=-1).tolist()

    id2label = model.config.id2label
    return [
        {"label": str(id2label[index]), "score": float(score)}
        for index, score in enumerate(probabilities)
    ]
