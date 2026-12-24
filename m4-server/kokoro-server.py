#!/usr/bin/env python3
"""
Kokoro FastAPI server for Xandrio audiobook player.

Install:
  python3 -m venv kokoro-venv
  kokoro-venv/bin/pip install "kokoro>=0.9.2" soundfile fastapi uvicorn numpy setproctitle
  brew install espeak-ng

Run:
  kokoro-venv/bin/python m4-server/kokoro-server.py

POST /tts { "text": "...", "voice": "af_heart", "language": "en" }
     -> WAV audio bytes (24kHz mono)
POST /warm { "voice": "af_heart" }  loads the model before it is needed
GET /health

The model is unloaded after KOKORO_IDLE_UNLOAD_SECONDS (default 900, 0 = never)
without synthesis. See engine_idle.py.
"""

import asyncio
import copy
import io
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from functools import lru_cache

import engine_idle
import kokoro_fast

# Allocator settings only cover memory allocated after this call.
kokoro_fast.tune_allocator()

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel


def set_process_title(title: str) -> None:
    try:
        import setproctitle

        setproctitle.setproctitle(title)
        return
    except Exception:
        pass

    try:
        import ctypes

        libc = ctypes.CDLL(None)
        setproctitle_fn = getattr(libc, "setproctitle")
        setproctitle_fn.argtypes = [ctypes.c_char_p]
        setproctitle_fn(title.encode("utf-8"))
    except Exception:
        pass

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("kokoro-server")

SAMPLE_RATE = 24000
REPO_ID = os.environ.get("KOKORO_REPO_ID", "hexgrad/Kokoro-82M")
DEVICE = os.environ.get("KOKORO_DEVICE") or None
HOST = os.environ.get("KOKORO_HOST", "127.0.0.1")
PORT = int(os.environ.get("KOKORO_PORT", "8766"))
set_process_title(f"xandrio-kokoro:{PORT}")
DEFAULT_TORCH_THREADS = str(min(8, max(1, os.cpu_count() or 4)))
TORCH_THREADS = os.environ.get("KOKORO_TORCH_THREADS", DEFAULT_TORCH_THREADS)
PRELOAD_LANGS = [
    item.strip()
    for item in os.environ.get("KOKORO_PRELOAD_LANGS", "a,b").split(",")
    if item.strip()
]
PRELOAD_VOICES = [
    item.strip()
    for item in os.environ.get(
        "KOKORO_PRELOAD_VOICES",
        "af_heart,af_bella,am_adam,am_michael,bm_george,bm_lewis",
    ).split(",")
    if item.strip()
]

LANG_MAP = {
    "en": "a",
    "en-us": "a",
    "en-gb": "b",
    "es": "e",
    "fr": "f",
    "hi": "h",
    "it": "i",
    "ja": "j",
    "pt": "p",
    "zh": "z",
}

pipelines = {}
shared_model = None
acceleration = {"enabled": False, "reason": "model not loaded"}
idle_clock = engine_idle.IdleClock(engine_idle.idle_seconds("KOKORO_IDLE_UNLOAD_SECONDS"))
resumed_unloaded = False
unloading = False
http_server = None
_inference_lock = threading.Lock()
# Inference is serialized, so one long-lived thread runs all of it. A pool gave
# every worker its own OpenMP team and its own cached tensor memory.
_inference_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="kokoro")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    def load_all():
        _get_model()
        for lang_code in PRELOAD_LANGS:
            try:
                _get_pipeline(lang_code)
            except Exception:
                log.exception("Failed to preload Kokoro lang_code=%s", lang_code)
        for voice in PRELOAD_VOICES:
            try:
                _get_pipeline(_language_for_voice(voice)).load_voice(voice)
            except Exception:
                log.exception("Failed to preload Kokoro voice=%s", voice)

    async def unload_when_idle():
        global unloading
        while not (shared_model is not None and idle_clock.expired):
            await asyncio.sleep(idle_clock.poll_seconds)
        log.info("No synthesis for %.0fs; unloading the model", idle_clock.seconds)
        unloading = True
        http_server.should_exit = True

    # A first start proves that the model loads. A restart after idling must
    # stay small until somebody listens.
    if not resumed_unloaded:
        await asyncio.get_running_loop().run_in_executor(_inference_executor, load_all)
        idle_clock.touch()
    watcher = asyncio.create_task(unload_when_idle()) if http_server and idle_clock.seconds else None
    yield
    if watcher:
        watcher.cancel()
    if not unloading:
        kokoro_fast.discard_build()


app = FastAPI(lifespan=lifespan)


class TTSRequest(BaseModel):
    text: str
    voice: str = "af_heart"
    language: str = "en"
    format: str = "wav"
    require_cuda_repo: str | None = None


class WarmRequest(BaseModel):
    voice: str = "af_heart"


@app.post("/warm", status_code=202)
async def warm(req: WarmRequest):
    def load():
        try:
            with idle_clock.busy():
                _get_pipeline(_language_for_voice(req.voice)).load_voice(req.voice)
        except Exception:
            log.exception("Failed to warm Kokoro voice=%s", req.voice)

    loaded = shared_model is not None
    idle_clock.touch()
    if not loaded:
        _inference_executor.submit(load)
    return {"loaded": loaded}


@app.get("/health")
def health():
    return {
        "ok": True,
        # The effective repository, not a literal: KOKORO_REPO_ID changes the
        # audio, and lib/kokoro-tuning.js scopes the cache by it.
        "model": REPO_ID,
        "repoId": REPO_ID,
        "acceleratedProtocol": 1,
        "loadedLanguages": sorted(pipelines.keys()),
        "preloadLanguages": PRELOAD_LANGS,
        "preloadVoices": PRELOAD_VOICES,
        "formats": ["wav", "mp3"],
        "device": str(_get_model().device) if shared_model is not None else DEVICE or "cpu",
        "torchThreads": TORCH_THREADS or "torch-default",
        "loaded": shared_model is not None,
        "idleUnloadSeconds": idle_clock.seconds,
        "acceleration": acceleration,
    }


def _configure_torch():
    if not TORCH_THREADS:
        return

    try:
        import torch

        torch.set_num_threads(max(1, int(TORCH_THREADS)))
        log.info("Set Kokoro torch threads to %s", torch.get_num_threads())
    except Exception:
        log.exception("Failed to set KOKORO_TORCH_THREADS=%s", TORCH_THREADS)


def _get_model():
    global shared_model, acceleration
    if shared_model is None:
        from kokoro import KModel

        _configure_torch()
        device = DEVICE
        if device is None:
            try:
                import torch

                device = "cuda" if torch.cuda.is_available() else "cpu"
            except Exception:
                device = "cpu"
        log.info("Loading Kokoro shared model repo_id=%s device=%s", REPO_ID, device)
        model = KModel(repo_id=REPO_ID).to(device).eval()
        import torch

        acceleration = kokoro_fast.install(model, torch.get_num_threads())
        shared_model = model
    return shared_model


def _get_pipeline(language: str):
    from kokoro import KPipeline

    normalized = language.lower()
    lang_code = normalized if normalized in LANG_MAP.values() else LANG_MAP.get(normalized, "a")
    if lang_code not in pipelines:
        log.info("Loading Kokoro pipeline for lang_code=%s", lang_code)
        pipelines[lang_code] = KPipeline(lang_code=lang_code, repo_id=REPO_ID, model=_get_model())
    return pipelines[lang_code]


def _language_for_voice(voice: str) -> str:
    if isinstance(voice, str) and voice[:1].lower() in LANG_MAP.values():
        return voice[:1].lower()
    return "a"


def _pipeline_language(language: str, voice: str) -> str:
    """English text follows the voice's own accent.

    A book's declared region (en-GB, en-US) must not put British phonemes in an
    American voice or the reverse; only the voice decides the English accent.
    Other languages keep the requested pipeline.
    """
    normalized = str(language or "en").lower().replace("_", "-")
    lang_code = normalized if normalized in LANG_MAP.values() else LANG_MAP.get(
        normalized, LANG_MAP.get(normalized.split("-")[0], "a")
    )
    voice_code = _language_for_voice(voice)
    if lang_code in ("a", "b") and voice_code in ("a", "b"):
        return voice_code
    return lang_code


def _encode_audio(audio: np.ndarray, audio_format: str) -> tuple[bytes, str]:
    normalized = (audio_format or "wav").lower()
    buf = io.BytesIO()

    if normalized == "mp3":
        sf.write(buf, audio, SAMPLE_RATE, format="MP3")
        return buf.getvalue(), "audio/mpeg"

    if normalized != "wav":
        raise ValueError(f"Unsupported audio format: {audio_format}")

    sf.write(buf, audio, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buf.getvalue(), "audio/wav"


@lru_cache(maxsize=1)
def _device_voice(pipeline, voice: str):
    # A full book normally uses one voice. Keep only that pack on the GPU.
    return pipeline.load_voice(voice).to(pipeline.model.device)


def _render_cuda(pipeline, text: str, voice: str) -> np.ndarray:
    """Batch transfers, keeping Kokoro 0.9.4's per-segment duration and style.

    KModel.forward copies audio and timestamp data to the host at every
    sentence. We need only audio. The quiet pipeline runs exactly the same
    G2P and splits, then we transfer all token IDs and all PCM once each.
    """
    import torch

    model = pipeline.model
    quiet = copy.copy(pipeline)
    quiet.model = None
    segments = []
    tokens = []
    with torch.inference_mode():
        pack = _device_voice(pipeline, voice)
        for result in quiet(text):
            ps = result.phonemes
            start = len(tokens)
            tokens.append(0)
            tokens.extend(t for t in map(model.vocab.get, ps) if t is not None)
            tokens.append(0)
            if len(tokens) - start > model.context_length:
                raise ValueError("Kokoro context exceeded")
            segments.append((start, len(tokens), len(ps) - 1))
        if not segments:
            return np.empty(0, dtype=np.float32)
        ids = torch.tensor(tokens, device=model.device, dtype=torch.long)
        audio = []
        for start, end, style in segments:
            pcm, _ = model.forward_with_tokens(ids[None, start:end], pack[style], 1)
            audio.append(pcm.reshape(-1))
        return torch.cat(audio).float().cpu().numpy()


def _cuda_inference(text: str, voice: str, language: str):
    with _inference_lock:
        pipeline = _get_pipeline(_pipeline_language(language, voice))
        if pipeline.model.device.type != "cuda":
            raise RuntimeError("CUDA required for accelerated synthesis")
        return _render_cuda(pipeline, text, voice)


def _run_inference(text: str, voice: str, language: str, audio_format: str) -> tuple[bytes, str]:
    started = time.perf_counter()
    with _inference_lock:
        pipeline = _get_pipeline(_pipeline_language(language, voice))
        chunks = []
        for _graphemes, _phonemes, audio in pipeline(text, voice=voice):
            chunks.append(np.asarray(audio, dtype=np.float32).squeeze())

    if not chunks:
        return b"", "audio/wav"

    combined = np.concatenate(chunks).astype(np.float32)
    audio_bytes, media_type = _encode_audio(combined, audio_format)
    log.info(
        "Synthesized %d chars with voice=%s language=%s format=%s in %.2fs",
        len(text),
        voice,
        language,
        audio_format,
        time.perf_counter() - started,
    )
    return audio_bytes, media_type


@app.post("/tts")
async def synthesize(req: TTSRequest):
    if not req.text.strip():
        raise HTTPException(400, "Empty text")

    accelerated = req.require_cuda_repo is not None
    if accelerated and (req.require_cuda_repo != REPO_ID or
                        shared_model is None or shared_model.device.type != "cuda"):
        raise HTTPException(409, "Requested CUDA model unavailable")
    try:
        with idle_clock.busy():
            loop = asyncio.get_running_loop()
            if accelerated:
                pcm = await loop.run_in_executor(
                    _inference_executor, _cuda_inference, req.text, req.voice, req.language
                )
                if not pcm.size:
                    raise ValueError("No audio generated")
                # Encode on the host while the next request runs on the GPU.
                audio_bytes, media_type = await asyncio.to_thread(_encode_audio, pcm, req.format)
            else:
                audio_bytes, media_type = await loop.run_in_executor(
                    _inference_executor, _run_inference, req.text, req.voice, req.language, req.format
                )
    except ValueError as err:
        raise HTTPException(400, str(err)) from err
    except Exception as err:
        log.exception("Kokoro synthesis failed")
        raise HTTPException(500, str(err)) from err

    if not audio_bytes:
        raise HTTPException(500, "No audio generated")

    headers = {"X-Xandrio-Device": "cuda"} if accelerated else {}
    return Response(content=audio_bytes, media_type=media_type, headers=headers)


if __name__ == "__main__":
    import uvicorn

    listener, resumed_unloaded = engine_idle.listen(HOST, PORT)
    # uvicorn closes the socket it is given; the duplicate keeps the port open.
    handover = listener.dup()
    http_server = uvicorn.Server(uvicorn.Config(app, log_level="info"))
    try:
        http_server.run(sockets=[listener])
    except KeyboardInterrupt:
        raise SystemExit(130)
    if not http_server.started:
        raise SystemExit(3)
    if unloading:
        engine_idle.restart_unloaded(handover)
