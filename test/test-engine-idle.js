'use strict';

// Drives m4-server/engine_idle.py the way both narration engines use it: a
// loaded worker goes idle, replaces itself in place, and keeps its port.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { createEngineWarmup } = require('../lib/engine-warmup');

const ENGINE = `
import http.server, os, sys, threading, time
sys.path.insert(0, sys.argv[1])
import engine_idle

clock = engine_idle.IdleClock(engine_idle.idle_seconds("IDLE"))
sock, resumed = engine_idle.listen("127.0.0.1", 0)
loaded = not resumed

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        global loaded
        if self.path == "/tts":
            with clock.busy():
                loaded = True
                time.sleep(0.6)
        body = f"{os.getpid()} {loaded}".encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)

server = http.server.HTTPServer(sock.getsockname(), Handler, bind_and_activate=False)
server.socket.close(); server.socket = sock
def watch():
    while not (loaded and clock.expired): time.sleep(clock.poll_seconds)
    server.shutdown()
threading.Thread(target=watch, daemon=True).start()
if not resumed: print(sock.getsockname()[1], flush=True)
server.serve_forever(poll_interval=0.02)
engine_idle.restart_unloaded(sock)
`;

let passed = 0;
let failed = 0;
async function test(name, callback) {
  try {
    await callback();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${error.stack || error.message}`);
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const python = ['python3', 'python'].find(name =>
    spawnSync(name, ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))']).status === 0);

  if (!python) console.log('  - idle restart skipped: no Python 3.10+');
  else await test('an idle engine restarts unloaded with the same PID and refuses no request', async () => {
    const engine = spawn(python, ['-c', ENGINE, path.join(__dirname, '../m4-server')], {
      env: { ...process.env, IDLE: '0.4', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'inherit']
    });
    try {
      const port = await new Promise((resolve, reject) => {
        engine.stdout.once('data', data => resolve(Number(String(data).trim())));
        engine.once('exit', code => reject(new Error(`engine exited with ${code}`)));
      });
      const ask = async route => (await (await fetch(`http://127.0.0.1:${port}${route}`)).text()).split(' ');
      assert.deepEqual(await ask('/health'), [String(engine.pid), 'True']);
      // Longer than the idle limit: work in progress must hold the model.
      assert.deepEqual(await ask('/tts'), [String(engine.pid), 'True']);
      // Health checks span the restart. They neither fail nor keep it loaded.
      let state;
      for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
        state = await ask('/health');
        assert.equal(state[0], String(engine.pid));
        if (state[1] === 'False') break;
        await wait(20);
      }
      assert.equal(state[1], 'False', 'the model was never unloaded');
      assert.deepEqual(await ask('/tts'), [String(engine.pid), 'True'], 'the next request loads it again');
      assert.equal(engine.exitCode, null);
    } finally {
      engine.kill('SIGKILL');
    }
  });

  await test('opening the library warms only an engine that unloads, once a minute', async () => {
    const requests = [];
    let clock = 0;
    const warm = createEngineWarmup({
      now: () => clock,
      fetch: async (url, options) => {
        requests.push([url, JSON.parse(options.body)]);
        throw new Error('engine is down');
      },
      resolveEngine: voice => voice.startsWith('kokoro:')
        ? { id: 'kokoro', http: { unloadsWhenIdle: true, baseUrl: () => 'http://engine' }, engineVoice: 'am_michael' }
        : { id: 'edge', http: undefined }
    });
    assert.equal(warm(null), false);
    assert.equal(warm('en-US-Edge'), false);
    assert.equal(warm('kokoro:am_michael'), true);
    assert.equal(warm('kokoro:am_michael'), false);
    clock = 60 * 1000;
    assert.equal(warm('kokoro:am_michael'), true);
    await wait(5);
    assert.deepEqual(requests, Array(2).fill(['http://engine/warm', { voice: 'am_michael' }]));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
