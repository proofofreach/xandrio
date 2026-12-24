# Optional-engine Python locks

`requirements-kokoro.txt` and `requirements-chatterbox.txt` are complete,
hash-checked production locks. They support only CPython 3.12 on Linux x86_64
with CPU-only PyTorch. The Dockerfiles fail before installation on every other
target rather than allowing pip to resolve a different graph.

The optional `requirements-kokoro-cuda.txt` targets the same Linux and
Python versions. It uses PyPI PyTorch with CUDA 13. Its shared dependencies
match the CPU lock so moving synthesis between machines preserves the text
and pronunciation pipeline. The standalone image is built on the GPU host.

Jieba ships only as source. Kokoro builds its hash-pinned archive for Mandarin segmentation. All other packages require wheels.

Install a lock exactly as the images do:

```sh
python3.12 -m pip install --require-hashes --only-binary=:all: --no-binary=jieba \
  -r python/requirements-kokoro.txt
python3.12 -m pip install --no-deps --require-hashes --only-binary=:all: \
  -r python/requirements-chatterbox.txt
```

The Chatterbox install needs `--no-deps`: the lock carries security overrides
(`python/overrides-chatterbox.txt`) that supersede chatterbox-tts's stale
exact pins, and pip's resolver would otherwise re-impose them. The lock is
complete and hash-checked, so skipping resolution loses nothing.

Regenerate only on a reviewed dependency update, using uv 0.10.8 or later.
The command must run against the named target platform; do not run an
unqualified compile on macOS and commit its result.

```sh
uv pip compile python/requirements-kokoro.in --python 3.12 \
  --python-platform x86_64-unknown-linux-gnu --torch-backend cpu \
  --index-strategy unsafe-best-match --only-binary :all: --no-binary jieba --generate-hashes --emit-index-url \
  --output-file python/requirements-kokoro.txt

# Regenerate the CUDA graph after reviewing the CPU graph.
shared=$(mktemp)
resolved=$(mktemp)
awk '/^[a-zA-Z0-9_.-]+==/ && !/^torch==/ {print $1}' python/requirements-kokoro.txt > "$shared"
uv pip compile python/requirements-kokoro-cuda.in -c "$shared" --python 3.12 \
  --python-platform x86_64-unknown-linux-gnu --only-binary :all: --no-binary jieba \
  --generate-hashes --emit-index-url --no-annotate --no-header \
  --output-file "$resolved" && {
  printf '%s\n' '# Fully resolved, hash-checked lock for Linux x86_64 / CPython 3.12.' \
    '# Generated from python/requirements-kokoro-cuda.in; see python/LOCKING.md.'
  cat "$resolved"
} > python/requirements-kokoro-cuda.txt
rm "$shared" "$resolved"

uv pip compile python/requirements-chatterbox.in --override python/overrides-chatterbox.txt \
  --python 3.12 \
  --python-platform x86_64-unknown-linux-gnu --torch-backend cpu \
  --index-strategy unsafe-best-match --only-binary :all: --generate-hashes --emit-index-url \
  --output-file python/requirements-chatterbox.txt
```

`python/overrides-chatterbox.txt` supersedes chatterbox-tts's stale exact
pins (torch, torchaudio, transformers, diffusers, gradio, safetensors) with
the first security-patched versions; review it whenever chatterbox-tts is
bumped, and delete any override upstream no longer forces.

Review the diff, then run the matching hash-enforced dry run or a Linux x86_64
image build. `requirements-chatterbox-mlx.txt` remains a separate macOS MLX
development path; it is not consumed by either Linux image.

`requirements-kokoro-macos-arm64.txt` is the CPython 3.12 macOS 14+ Apple
Silicon lock. `requirements-chatterbox-mlx.txt` is the CPython 3.14 macOS 14+
Apple Silicon lock. Regenerate them only on a macOS 14+ Apple Silicon host:

```sh
uv pip compile python/requirements-kokoro-macos-arm64.in --python 3.12 \
  --only-binary :all: --no-binary jieba --generate-hashes --emit-index-url \
  --output-file python/requirements-kokoro-macos-arm64.txt

uv pip compile python/requirements-chatterbox-mlx.in --python 3.14 \
  --only-binary :all: --generate-hashes --emit-index-url \
  --output-file python/requirements-chatterbox-mlx.txt
```

uv's generic `aarch64-apple-darwin` target currently models macOS 13, while
the locked MLX and PyTorch wheels require macOS 14; native resolution is
therefore the faithful target check.
