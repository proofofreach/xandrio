"""Faster CPU inference for Kokoro, with the same audio.

PyTorch spends almost all of a Kokoro render in the vocoder's residual blocks.
`install()` replaces them with kokoro_fast.cpp (FFT convolution, compiled for
the host CPU at startup) and removes three avoidable costs around them:

* page faults: glibc returned every large tensor to the kernel and faulted it
  back in for the next operator (`tune_allocator`, call before importing torch);
* packed one-item batches, which force PyTorch's per-step LSTM path;
* nine noise draws per sample that are immediately summed. One draw with the
  summed variance has the same distribution.

Everything is optional. Without a compiler with OpenMP, on a GPU, or if any
block fails its comparison with PyTorch, the stock model is used unchanged.
KOKORO_FAST=0 turns it off; KOKORO_FAST_LIB names a prebuilt library.
"""

import ctypes
import logging
import os
import shutil
import subprocess
import sys
import tempfile

log = logging.getLogger("kokoro-fast")

SOURCE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kokoro_fast.cpp")
ABI = 1
MAX_RELATIVE_ERROR = 1e-4
_FLOATS = ctypes.POINTER(ctypes.c_float)


def tune_allocator() -> bool:
    """Keep freed tensor memory mapped so the next operator can reuse it."""
    if not sys.platform.startswith("linux") or os.environ.get("KOKORO_FAST") == "0":
        return False
    try:
        mallopt = ctypes.CDLL(None).mallopt
    except (AttributeError, OSError):
        return False  # musl has no mallopt
    # M_ARENA_MAX, M_MMAP_MAX, M_TRIM_THRESHOLD, M_TOP_PAD (malloc.h)
    settings = ((-8, 1), (-4, 0), (-1, 2**31 - 1), (-2, 64 << 20))
    return all([mallopt(name, value) == 1 for name, value in settings])


def _build(directory: str) -> str:
    compiler = os.environ.get("CXX") or shutil.which("g++") or shutil.which("c++")
    if not compiler:
        raise RuntimeError("no C++ compiler")
    output = os.path.join(directory, "kokoro_fast.so")
    subprocess.run(
        [compiler, "-O3", "-march=native", "-ffp-contract=fast", "-fopenmp", "-shared", "-fPIC", SOURCE, "-o", output],
        check=True, capture_output=True, text=True, timeout=180,
    )
    return output


def _built_library() -> str:
    """Build once per service start: the binary then matches this CPU and source.

    An idle engine restarts in place (engine_idle.py) and keeps its environment,
    so it finds the library it already built. discard_build() ends that.
    """
    directory = os.environ.get("KOKORO_FAST_BUILD_DIR")
    if not directory or not os.path.isdir(directory):
        directory = os.environ["KOKORO_FAST_BUILD_DIR"] = tempfile.mkdtemp(prefix="kokoro-fast-")
    output = os.path.join(directory, "kokoro_fast.so")
    return output if os.path.exists(output) else _build(directory)


def discard_build() -> None:
    os.environ.pop("KOKORO_FAST_VERIFIED", None)
    directory = os.environ.pop("KOKORO_FAST_BUILD_DIR", None)
    if directory:
        shutil.rmtree(directory, ignore_errors=True)


def _load():
    prebuilt = os.environ.get("KOKORO_FAST_LIB")
    if prebuilt:
        lib = ctypes.CDLL(prebuilt)
    else:
        lib = ctypes.CDLL(_built_library())
    if lib.kf_abi() != ABI:
        raise RuntimeError("library does not match kokoro_fast.py")
    if not lib.kf_parallel():
        raise RuntimeError("library was built without OpenMP")
    lib.kf_block_new.restype = ctypes.c_void_p
    lib.kf_block_free.argtypes = [ctypes.c_void_p]
    lib.kf_block_run.argtypes = [ctypes.c_void_p, ctypes.c_int, _FLOATS, _FLOATS, _FLOATS, _FLOATS, ctypes.c_int]
    lib.kf_block_run.restype = None
    return lib


def _pointer(tensor):
    return ctypes.cast(tensor.data_ptr(), _FLOATS)


def _weight(conv):
    # weight_norm refreshes conv.weight only in a forward pass, so right after
    # loading a checkpoint it still holds the random initial value.
    import torch

    if hasattr(conv, "weight_g"):
        return torch._weight_norm(conv.weight_v, conv.weight_g, 0)
    return conv.weight


def _fast_block(lib, block, threads):
    import torch

    def interleave(first, second):
        return [item for pair in zip(first, second) for item in pair]

    convs = interleave(block.convs1, block.convs2)
    norms = interleave(block.adain1, block.adain2)
    alphas = interleave(block.alpha1, block.alpha2)
    channels, kernel = convs[0].in_channels, convs[0].kernel_size[0]
    if len(convs) != 6 or any(
        c.in_channels != channels or c.out_channels != channels or c.kernel_size != (kernel,) or c.stride != (1,)
        or c.groups != 1 or c.padding != ((kernel * c.dilation[0] - c.dilation[0]) // 2,) for c in convs
    ):
        raise RuntimeError("unexpected residual block layout")

    keep = []  # the library copies the weights; hold them only for the call

    def pack(tensors):
        tensors = [t.detach().float().contiguous() for t in tensors]
        keep.append(tensors)
        return (_FLOATS * 6)(*[_pointer(t) for t in tensors])

    handle = lib.kf_block_new(
        channels, kernel, (ctypes.c_int * 6)(*[c.dilation[0] for c in convs]),
        pack([_weight(c) for c in convs]), pack([c.bias for c in convs]),
        pack([n.norm.weight for n in norms]), pack([n.norm.bias for n in norms]), pack(alphas),
        # Larger transforms need fewer multiplies but more weight memory (C^2 per bin).
        32 if channels >= 256 else 64,
    )
    if not handle:
        raise RuntimeError("could not prepare a residual block")

    class FastBlock(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.styles = torch.nn.ModuleList([n.fc for n in norms])

        def forward(self, x, s):
            if x.shape[0] != 1:
                return torch.cat([self(x[i:i + 1], s[i:i + 1]) for i in range(x.shape[0])])
            x = x.contiguous()
            style = torch.cat([fc(s)[0] for fc in self.styles]).contiguous()
            out, scratch = torch.empty_like(x), torch.empty_like(x)
            lib.kf_block_run(handle, x.shape[2], _pointer(x), _pointer(style), _pointer(out), _pointer(scratch), threads)
            return out

        def __del__(self):
            lib.kf_block_free(handle)

    return FastBlock().eval()


def _check(block, fast, length):
    import torch

    generator = torch.Generator().manual_seed(length)
    x = torch.randn(1, block.convs1[0].in_channels, length, generator=generator)
    s = torch.randn(1, block.adain1[0].fc.in_features, generator=generator) * 0.3
    expected, actual = block(x, s), fast(x, s)
    error = ((actual - expected).norm() / expected.norm()).item()
    if not error < MAX_RELATIVE_ERROR:  # also rejects NaN
        raise RuntimeError(f"residual block differs from PyTorch by {error:.1e}")
    return error


def _source_forward(source):
    import torch

    sines = source.l_sin_gen
    weight, bias = source.l_linear.weight[0].detach(), source.l_linear.bias.detach()
    spread = weight.norm()
    harmonics = torch.arange(1, sines.harmonic_num + 2, dtype=torch.float32)[None, None]

    def forward(f0):
        voiced = (f0 > sines.voiced_threshold).float()
        noise = voiced * sines.noise_std + (1 - voiced) * sines.sine_amp / 3
        tone = (sines._f02sine(f0 * harmonics) @ weight[:, None]) * sines.sine_amp * voiced
        # Generator reads only the first value.
        return torch.tanh(tone + bias + noise * spread * torch.randn_like(f0)), None, voiced

    return forward


def _unpacked(encoder, forward, length_axis):
    """Use `forward` for one full-length item, where packing changes nothing."""
    stock = encoder.forward

    def call(x, *args):
        lengths = args[-2]
        if x.shape[0] == 1 and int(lengths[0]) == x.shape[length_axis]:
            return forward(x, *args)
        return stock(x, *args)

    return call


def _text_encoder_forward(encoder):
    def forward(x, _lengths, _mask):
        x = encoder.embedding(x).transpose(1, 2)
        for layer in encoder.cnn:
            x = layer(x)
        return encoder.lstm(x.transpose(1, 2))[0].transpose(1, 2)

    return _unpacked(encoder, forward, 1)


def _duration_encoder_forward(encoder):
    import torch

    def forward(x, style, _lengths, _mask):
        s = style[:, None].expand(1, x.shape[2], -1)
        x = torch.cat([x.transpose(1, 2), s], -1)
        for layer in encoder.lstms:
            x = layer(x)[0] if isinstance(layer, torch.nn.LSTM) else torch.cat([layer(x, style), s], -1)
        return x

    return _unpacked(encoder, forward, 2)


def install(model, threads: int) -> dict:
    """Swap in the fast path. Returns what /health reports."""
    if os.environ.get("KOKORO_FAST") == "0":
        return {"enabled": False, "reason": "disabled by KOKORO_FAST=0"}
    import torch

    try:
        if model.device.type != "cpu":
            raise RuntimeError(f"model runs on {model.device.type}")
        lib = _load()
        generator = model.decoder.generator
        # An unloaded restart keeps this library, CPU and environment. The
        # comparison it already passed takes longer than loading the weights.
        verified = os.environ.get("KOKORO_FAST_VERIFIED")
        with torch.no_grad():
            replacements, worst, checked = [], float(verified or 0), set()
            for blocks in (generator.resblocks, generator.noise_res):
                for index, block in enumerate(blocks):
                    fast = _fast_block(lib, block, threads)
                    shape = (block.convs1[0].in_channels, block.convs1[0].kernel_size[0])
                    if not verified:
                        for length in (37,) if shape in checked else (37, 1500):
                            worst = max(worst, _check(block, fast, length))
                        checked.add(shape)
                    replacements.append((blocks, index, fast))
            source = _source_forward(generator.m_source)
            text = _text_encoder_forward(model.text_encoder)
            duration = _duration_encoder_forward(model.predictor.text_encoder)
    except Exception as err:
        detail = (getattr(err, "stderr", None) or str(err)).strip().splitlines()
        reason = detail[0][:200] if detail else type(err).__name__
        log.warning("Kokoro fast path unavailable, using PyTorch: %s", reason)
        return {"enabled": False, "reason": reason}

    # Nothing above changed the model, so a failure leaves it stock.
    for blocks, index, fast in replacements:
        blocks[index] = fast
    generator.m_source.forward = source
    model.text_encoder.forward = text
    model.predictor.text_encoder.forward = duration
    os.environ["KOKORO_FAST_VERIFIED"] = repr(worst)
    log.info("Kokoro fast path ready: %d blocks, %d threads, max error %.1e", len(replacements), threads, worst)
    return {"enabled": True, "maxRelativeError": float(f"{worst:.1e}")}
