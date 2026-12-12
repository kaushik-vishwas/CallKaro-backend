"""
Hugging Face Inference Endpoint handler for CallKaro receiver onboarding voice check.

Runs audeering/wav2vec2-large-robust-24-ft-age-gender on a Hugging Face Inference
Endpoint (GPU/CPU managed by Hugging Face). The CallKaro backend POSTs a 16 kHz,
16-bit PCM WAV body and gets back the same shape the local voice-service returns:

    [{"label": "female", "score": 0.91}, {"label": "male", "score": 0.07}, {"label": "child", "score": 0.02}]

Architecture and label order follow the model card and config.json
(id2label: 0=female, 1=male, 2=child). Nothing from this file runs on the EC2 server.
"""

import io
import os
import wave

import numpy as np
import torch
import torch.nn as nn
from transformers import Wav2Vec2FeatureExtractor
from transformers.models.wav2vec2.modeling_wav2vec2 import (
    Wav2Vec2Model,
    Wav2Vec2PreTrainedModel,
)

MODEL_ID = os.getenv("MODEL_ID", "audeering/wav2vec2-large-robust-24-ft-age-gender")
SAMPLE_RATE = 16000
MAX_SECONDS = 120
LABELS = ["female", "male", "child"]  # config.json id2label, in output order


class ModelHead(nn.Module):
    """Classification head (as in the model card)."""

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
        self.init_weights()

    def forward(self, input_values):
        outputs = self.wav2vec2(input_values)
        hidden_states = torch.mean(outputs[0], dim=1)
        logits_age = self.age(hidden_states)
        logits_gender = torch.softmax(self.gender(hidden_states), dim=1)
        return hidden_states, logits_age, logits_gender


def read_wav_16k(data: bytes) -> np.ndarray:
    """Decode a 16-bit PCM, 16 kHz WAV into mono float32 samples in [-1, 1]."""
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


def _request_bytes(data) -> bytes:
    """Get the raw WAV bytes from the endpoint payload (raw body or {"inputs": ...})."""
    payload = data.get("inputs", data) if isinstance(data, dict) else data
    if isinstance(payload, (bytes, bytearray)):
        return bytes(payload)
    if isinstance(payload, str):
        import base64

        try:
            return base64.b64decode(payload, validate=True)
        except ValueError as error:
            raise ValueError("Audio must be sent as raw WAV bytes.") from error
    raise ValueError("Audio must be sent as raw WAV bytes.")


class EndpointHandler:
    def __init__(self, path=""):
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.extractor = Wav2Vec2FeatureExtractor.from_pretrained(MODEL_ID)
        self.model = AgeGenderModel.from_pretrained(MODEL_ID).to(self.device)
        self.model.eval()

    def __call__(self, data):
        # Raising (instead of returning an error dict) makes the endpoint answer with an HTTP
        # error, which the backend treats as "service unavailable" and never as a valid result.
        samples = read_wav_16k(_request_bytes(data))
        if len(samples) == 0:
            raise ValueError("Audio is empty.")
        if len(samples) > MAX_SECONDS * SAMPLE_RATE:
            raise ValueError("Audio is too long.")

        inputs = self.extractor(samples, sampling_rate=SAMPLE_RATE, return_tensors="pt")
        with torch.no_grad():
            _, _, gender = self.model(inputs.input_values.to(self.device))
        scores = gender[0].float().cpu().tolist()
        return [
            {"label": label, "score": float(score)}
            for label, score in zip(LABELS, scores)
        ]
