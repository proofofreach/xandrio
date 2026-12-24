/**
 * Every deployment makes the Kokoro engine speak one short line per language.
 * A language that fails is not offered as a narrator until a later check hears
 * it speak. (Mandarin was once offered for hours while the engine lacked a
 * Python package it needs.)
 *
 * Run: node test/test-narrator-check.js
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-check-'));
const data = path.join(root, 'data');
fs.mkdirSync(data);
fs.mkdirSync(path.join(root, 'cache'));
process.env.DATA_DIR = data;
process.env.CACHE_DIR = path.join(root, 'cache');
process.env.XANDRIO_TOKEN = 'narrator-check-token';
process.env.KOKORO_AUTO_START = 'false';
process.env.MOSS_NANO_ENABLED = 'true';
process.env.MOSS_NANO_AUTO_START = 'false';
process.env.CHATTERBOX_AUTO_START = 'false';
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
  voice: 'kokoro:am_onyx',
  bookNarration: { 'mandarin-book': { voiceId: 'kokoro:zf_xiaoxiao', fallbackPolicy: 'wait' } }
}));
const stateFile = path.join(data, 'narrator-check.json');

const spoken = [];
const wave = Buffer.alloc(20_000, 1);
wave.write('RIFF', 0);
wave.write('WAVE', 8);
let answer = () => 200;
const engine = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const line = JSON.parse(body);
    spoken.push(line);
    const status = answer(line);
    if (!status) return req.socket.destroy();
    res.writeHead(status, { 'content-type': status === 200 ? 'audio/wav' : 'application/json' });
    res.end(status === 200 ? wave : JSON.stringify({ detail: "No module named 'ordered_set'" }));
  });
});

function check(url) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-narrators.js')], {
      env: { ...process.env, KOKORO_TTS_URL: url }
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('close', status => resolve({ status, output, last: output.trim().split('\n').at(-1) }));
  });
}

(async () => {
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${engine.address().port}`;
  const { getOfferedVoices, getAvailableVoices, getActiveVoice, getInstantVoiceFor, resolveNarrationContext, refreshSettingsSnapshots } = require('../server').__test;
  const mandarin = voices => voices.filter(voice => voice.id.startsWith('kokoro:z')).length;
  // The snapshot is keyed by time and size, so give each check its own second.
  let seconds = 0;
  const offered = async () => {
    if (fs.existsSync(stateFile)) {
      const at = new Date(Date.now() + (seconds += 5) * 1000);
      fs.utimesSync(stateFile, at, at);
    }
    await refreshSettingsSnapshots();
    return getOfferedVoices();
  };

  const everything = (await offered()).length;
  assert.equal(mandarin(await offered()), 4);
  console.log('  ✓ without a check, every narrator is offered');

  assert.equal((await check(url)).last, 'ok');
  const prefixes = new Set(spoken.map(line => line.voice[0]));
  const missing = (await getAvailableVoices()).filter(voice => voice.id.startsWith('kokoro:') &&
    !prefixes.has(voice.id.slice('kokoro:'.length)[0]));
  assert.deepEqual(missing.map(voice => voice.id), []);
  assert.equal((await offered()).length, everything);
  console.log('  ✓ the check speaks every language that has a narrator');

  answer = line => (line.voice.startsWith('z') ? 500 : 200);
  const broken = await check(url);
  assert.equal(broken.status, 0, 'a silent language does not fail a deployment');
  assert.equal(broken.last, 'hidden: Mandarin');
  assert.match(broken.output, /ordered_set/, 'the engine\'s own reason is shown');
  const voices = await offered();
  assert.equal(mandarin(voices), 0);
  assert.equal(voices.length, everything - 4);
  assert.equal(getActiveVoice('mandarin-book'), 'kokoro:zf_xiaoxiao');
  console.log('  ✓ a language that fails is not offered, and books that already use it keep their narrator');

  const requested = async (bookId, voiceId) => {
    try { return (await resolveNarrationContext(bookId, 0, { voiceId })).actualVoiceId; } catch (error) { return error.statusCode; }
  };
  assert.equal(await requested('english-book', 'kokoro:zf_xiaoxiao'), 400);
  assert.equal(await requested('mandarin-book', 'kokoro:zf_xiaoxiao'), 'kokoro:zf_xiaoxiao');
  assert.equal(getInstantVoiceFor('chatterbox:brick-scott'), 'kokoro:am_onyx');
  const nano = (await getAvailableVoices()).filter(voice => voice.id.startsWith('moss-nano:') && voice.languageCode === 'zh');
  assert(nano.length > 0);
  assert.deepEqual(nano.filter(voice => String(voice.pairedInstantVoice).startsWith('kokoro:z')), []);
  console.log('  ✓ it cannot be reached by a playback request or as a stand-in either');

  for (const status of [0, 503, 429]) {
    answer = () => status;
    assert.equal((await check(url)).last, 'unknown', `status ${status}`);
  }
  assert.equal(mandarin(await offered()), 0);
  assert.equal((await offered()).length, everything - 4);
  console.log('  ✓ an engine that is unreachable or overloaded changes nothing');

  let hiccup = true;
  answer = line => {
    if (!line.voice.startsWith('b') || !hiccup) return 200;
    hiccup = false;
    return 500;
  };
  assert.equal((await check(url)).last, 'ok');
  assert.equal((await offered()).length, everything);
  console.log('  ✓ one failed attempt is repeated, and a language that speaks again is offered again');

  console.log('narrator check: 6 passed, 0 failed');
  engine.close();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
