"""
Local voice gender classifier for CallKaro receiver onboarding.

Runs an open-source Hugging Face model on this machine (CPU). No external API,
no token, no per-request cost. The Node backend calls POST /classify.

Default model: audeering/wav2vec2-large-robust-24-ft-age-gender (age + gender head,
labels female / male / child). Set VOICE_GENDER_MODEL_ID to another audio-classification
model to use the standard transformers loader instead.

Start:  uvicorn app:app --host 127.0.0.1 --port 8001
"""

import io
import os
import wave

import numpy as np
import torch
import torch.nn as nn
from fastapi import FastAPI, HTTPException, Request
from transformers import (
    AutoFeatureExtractor,
    AutoModelForAudioClassification,
    Wav2Vec2FeatureExtractor,
)
from transformers.models.wav2vec2.modeling_wav2vec2 import (
    Wav2Vec2Model,
    Wav2Vec2PreTrainedModel,
)

MODEL_ID = os.getenv(
    "VOICE_GENDER_MODEL_ID",
    "audeering/wav2vec2-large-robust-24-ft-age-gender",
)
SAMPLE_RATE = 16000
MAX_SECONDS = 120
AGE_GENDER_MODEL = "age-gender" in MODEL_ID  # audeering age/gender architecture


class ModelHead(nn.Module):
    """Classification head (same as the model card)."""

    def __init__(self, config, num_labels):
        super().__init__()
        self.dense = nn.Linear(config.hidden_size, config.hidden_size)
        self.dropout = nn.Dropout(config.final_dropout)
        self.out_proj = nn.Linear(config.hidden_size, num_labels)

    def forward(self, features, **kwargs):
        x = self.dropout(features)
        x = self.dense(x)
        x = torch.tanh(x)
        x = self.dropout(x)
        return self.out_proj(x)


class AgeGenderModel(Wav2Vec2PreTrainedModel):
    """Age regression + gender (female, male, child) head, as in the model card."""

    def __init__(self, config):
        super().__init__(config)
        self.config = config
        self.wav2vec2 = Wav2Vec2Model(config)
        self.age = ModelHead(config, 1)
        self.gender = ModelHead(config, 3)
        # post_init() is the transformers 4.x and 5.x way to finish init; init_weights() fails on 5.x.
        self.post_init()

    def forward(self, input_values):
        outputs = self.wav2vec2(input_values)
        hidden_states = torch.mean(outputs[0], dim=1)
        logits_age = self.age(hidden_states)
        logits_gender = torch.softmax(self.gender(hidden_states), dim=1)
        return hidden_states, logits_age, logits_gender


app = FastAPI(title="CallKaro voice gender service")

# Load once at startup; the first load downloads the model weights (cached afterwards).
if AGE_GENDER_MODEL:
    extractor = Wav2Vec2FeatureExtractor.from_pretrained(MODEL_ID)
    model = AgeGenderModel.from_pretrained(MODEL_ID)
    LABELS = ["female", "male", "child"]  # config.json id2label, in output order
else:
    extractor = AutoFeatureExtractor.from_pretrained(MODEL_ID)
    model = AutoModelForAudioClassification.from_pretrained(MODEL_ID)
    LABELS = None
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
    labels = LABELS or model.config.id2label
    return {"ok": True, "model": MODEL_ID, "labels": labels}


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
        if AGE_GENDER_MODEL:
            _, _, gender = model(inputs.input_values)
            probabilities = gender[0].tolist()
        else:
            logits = model(**inputs).logits[0]
            probabilities = torch.softmax(logits, dim=-1).tolist()

    labels = LABELS or [model.config.id2label[i] for i in range(len(probabilities))]
    return [
        {"label": str(label), "score": float(score)}
        for label, score in zip(labels, probabilities)
    ]
