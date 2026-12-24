/**
 * Which Kokoro languages have been heard to speak.
 *
 * Each language needs its own Python packages, and the engine is healthy
 * without them: it fails only when somebody listens. So a deployment asks for
 * one short line per language (scripts/check-narrators.js) and the server does
 * not offer the narrators of a language that failed.
 */

// The first letter of a Kokoro voice is its language.
const LANGUAGES = Object.freeze({
  a: { name: 'American English', voice: 'af_heart', language: 'en-US', text: 'Hello.' },
  b: { name: 'British English', voice: 'bf_emma', language: 'en-GB', text: 'Hello.' },
  z: { name: 'Mandarin', voice: 'zf_xiaoxiao', language: 'zh', text: '你好。' }
});

const MIN_AUDIO_BYTES = 1000;

async function speak(engineUrl, { voice, language, text }, timeoutMs) {
  try {
    const response = await fetch(`${engineUrl}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice, language }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = Buffer.from(await response.arrayBuffer());
    if (response.ok && body.length >= MIN_AUDIO_BYTES) return { speaks: true };
    return { speaks: false, reason: response.ok ? 'no audio' : `HTTP ${response.status} ${body.toString().slice(0, 300)}` };
  } catch (error) {
    // Not reached, or too slow: this says nothing about the language.
    return { speaks: null, reason: error.cause?.message || error.message };
  }
}

/** Each language → { speaks: true | false | null, reason }; null is unknown. */
async function checkNarrators({ engineUrl, timeoutMs = 60_000 }) {
  const results = {};
  for (const [code, line] of Object.entries(LANGUAGES)) {
    results[code] = await speak(engineUrl, line, timeoutMs);
    if (results[code].speaks === false) results[code] = await speak(engineUrl, line, timeoutMs);
    if (results[code].speaks === null) break; // The others would wait as long.
  }
  return results;
}

function speaksFor(voiceId, state) {
  const id = String(voiceId);
  return !id.startsWith('kokoro:') || state?.languages?.[id.charAt('kokoro:'.length)] !== false;
}

module.exports = { LANGUAGES, checkNarrators, speaksFor };
