"""Exercise CUDA request handling and transfer batching without a GPU or a model download."""

import asyncio
import importlib.util
import io
import sys
from pathlib import Path
from types import SimpleNamespace

import soundfile as sf
import torch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "m4-server"))
spec = importlib.util.spec_from_file_location("worker", root / "m4-server/kokoro-server.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

# Use existing speech samples as the two returned tensors. Distinct segment
# lengths also exercise the phoneme-to-style lookup and unknown-token filtering.
samples, rate = sf.read(root / "tts-benchmark-samples/kokoro-af-heart.wav", dtype="float32")
assert rate == 24000
segments = (samples[:1111], samples[1111:])
calls = []


class Model:
    device = torch.device("cpu")
    context_length = 512
    vocab = {"a": 3, "b": 7}

    def forward_with_tokens(self, ids, style, speed):
        calls.append((ids.tolist(), style.item(), speed))
        return torch.from_numpy(segments[len(calls) - 1]), None


class Pipeline:
    model = Model()

    def load_voice(self, voice):
        assert voice == "af_heart"
        return torch.arange(5)

    def __call__(self, text):
        assert self.model is None and text == "two segments"
        yield SimpleNamespace(phonemes="a?b")
        yield SimpleNamespace(phonemes="b")


async def check():
    pipeline = Pipeline()
    pcm = worker._render_cuda(pipeline, "two segments", "af_heart")
    assert calls == [([[0, 3, 7, 0]], 2, 1), ([[0, 7, 0]], 0, 1)]
    assert pipeline.model and (pcm == samples).all()
    request = worker.TTSRequest(text="two segments", require_cuda_repo=worker.REPO_ID)
    for repo, device in [("wrong", "cuda"), (worker.REPO_ID, "cpu")]:
        worker.shared_model = SimpleNamespace(device=torch.device(device))
        request.require_cuda_repo = repo
        try:
            await worker.synthesize(request)
        except worker.HTTPException as error:
            assert error.status_code == 409
        else:
            raise AssertionError("accepted an incompatible worker")
    worker.shared_model = SimpleNamespace(device=torch.device("cuda"))
    worker._cuda_inference = lambda text, voice, language: pcm
    response = await worker.synthesize(request)
    assert response.headers["x-xandrio-device"] == "cuda"
    assert response.media_type == "audio/wav"
    decoded, sample_rate = sf.read(io.BytesIO(response.body), dtype="float32")
    assert sample_rate == rate and (decoded == samples).all()
    print("Kokoro worker protocol, segment boundaries and PCM round trip passed")


asyncio.run(check())
