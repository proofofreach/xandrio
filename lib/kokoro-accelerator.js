'use strict';

// A dedicated, optional worker behind an operator-controlled loopback tunnel.
// Only the engine's text, language, voice and requested format cross the link.
// Reject redirects even on health checks. Never forward the book to a
// different endpoint just because the tunnel is down or misconfigured.
function createKokoroAccelerator({ env = process.env, now = Date.now, timeout = 12000 } = {}) {
  if (!env.KOKORO_GPU_URL) return null;
  const url = new URL(env.KOKORO_GPU_URL);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('KOKORO_GPU_URL must be a loopback origin (use a private tunnel for a remote GPU)');
  }

  const repo = env.KOKORO_REPO_ID || 'hexgrad/Kokoro-82M';
  let checkedUntil = 0;
  let blockedUntil = 0;
  let health = null;
  const stats = { requests: 0, responses: 0, fallbacks: 0, elapsedMs: 0 };

  async function check() {
    const response = await fetch(new URL('/health', url), {
      redirect: 'error', signal: AbortSignal.timeout(Math.min(timeout, 2000))
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Kokoro accelerator unavailable');
    }
    const length = Number(response.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length <= 0 || length > 65536) {
      await response.body?.cancel();
      throw new Error('Invalid Kokoro accelerator health response');
    }
    const status = await response.json();
    if (!status.ok || status.acceleratedProtocol !== 1 || !status.loaded || !/^cuda(:\d+)?$/.test(status.device) || status.repoId !== repo) {
      throw new Error('Kokoro accelerator has a different model or device');
    }
    checkedUntil = now() + 60000;
  }

  async function render(payload, signal, preempt) {
    const started = now();
    try {
      if (now() >= checkedUntil) {
        // The probe carries no user data. A cancelled caller must not cancel
        // the check for another chapter, or send its own text afterwards.
        health ??= check().finally(() => { health = null; });
        await health;
      }
      signal.throwIfAborted();
      preempt.throwIfAborted();
      stats.requests++;
      const response = await fetch(new URL('/tts', url), {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
        body: JSON.stringify({ ...payload, require_cuda_repo: repo }),
        signal: AbortSignal.any([signal, preempt, AbortSignal.timeout(timeout)])
      });
      const length = Number(response.headers.get('content-length'));
      const type = 'audio/wav';
      if (!response.ok || response.headers.get('x-xandrio-device') !== 'cuda' ||
          response.headers.get('content-type')?.split(';')[0] !== type ||
          !Number.isSafeInteger(length) || length < 44 || length > 32 * 1024 * 1024 ||
          response.headers.has('content-encoding')) {
        await response.body?.cancel();
        throw new Error('Unusable Kokoro accelerator response');
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      // The worker writes libsndfile PCM16 mono, 24 kHz. Reject bad headers
      // before ffmpeg so a corrupt worker response gets the same fallback.
      if (bytes.length !== length || length <= 44 || length % 2 ||
          bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) + 8 !== length ||
          bytes.toString('ascii', 8, 16) !== 'WAVEfmt ' || bytes.readUInt32LE(16) !== 16 ||
          bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1 ||
          bytes.readUInt32LE(24) !== 24000 || bytes.readUInt16LE(34) !== 16 ||
          bytes.toString('ascii', 36, 40) !== 'data' || bytes.readUInt32LE(40) + 44 !== length) {
        throw new Error('Incomplete Kokoro accelerator audio');
      }
      stats.responses++;
      return { bytes, type };
    } catch (cause) {
      signal.throwIfAborted();
      if (preempt.aborted) {
        stats.fallbacks++;
        throw Object.assign(new Error('Playback took priority'), { code: 'KOKORO_PLAYBACK' });
      }
      throw Object.assign(new Error('Kokoro accelerator failed', { cause }), { code: 'KOKORO_WORKER' });
    } finally {
      stats.elapsedMs += now() - started;
    }
  }

  function fallback() {
    stats.fallbacks++;
    checkedUntil = 0;
    if (blockedUntil <= now()) console.warn('[kokoro] GPU worker unavailable or audio rejected. Using the primary engine for 60s.');
    blockedUntil = now() + 60000;
  }
  // When playback claims this exact output, give the in-flight response
  // a short head start, then let the primary engine finish the same job.
  // Only the transport is interrupted. Mastering and publication keep the
  // original job signal and never race a second writer.
  function admit() {
    const preempt = new AbortController();
    let timer;
    function promote(priority) {
      if (priority === 'immediate' || priority === 'next') {
        timer ??= setTimeout(() => preempt.abort(), 1200);
      } else {
        clearTimeout(timer);
        timer = null;
      }
      return true;
    }
    return {
      promote, reprioritize: promote,
      render: (payload, signal) => render(payload, signal, preempt.signal),
      dispose: () => clearTimeout(timer)
    };
  }

  return { admit, fallback, available: () => now() >= blockedUntil, snapshot: () => ({ ...stats }) };
}

module.exports = { createKokoroAccelerator };
