#!/usr/bin/env node
// The parallel suite runner behind test/run-all.js. It must never run fewer
// suites than the serial one did, nor read a broken suite as green.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseRunnerArgs, planShard, judgeSuite, runSuites } = require('../scripts/lib/suite-runner');
const { SUITES, EXCLUSIVE } = require('./suites');

let passed = 0;
let failed = 0;
async function check(name, callback) {
  try { await callback(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (error) { failed += 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-runner-'));
  const suite = (name, source) => { fs.writeFileSync(path.join(dir, name), source); return name; };
  const run = (suites, options = {}) => runSuites({ suites, directory: dir, cwd: dir, log: () => {}, ...options });
  const traced = name => suite(name, `
    const fs = require('fs'); const log = ${JSON.stringify(path.join(dir, 'trace'))};
    fs.appendFileSync(log, 'start ${name}\\n');
    setTimeout(() => { fs.appendFileSync(log, 'end ${name}\\n'); console.log('1 passed, 0 failed'); }, 250);`);
  const mostAtOnce = () => {
    let now = 0; let most = 0;
    for (const line of fs.readFileSync(path.join(dir, 'trace'), 'utf8').trim().split('\n')) {
      now += line.startsWith('start') ? 1 : -1; most = Math.max(most, now);
    }
    return most;
  };

  await check('every shard count covers every suite exactly once', () => {
    for (const total of [1, 2, 3, 4, 7]) {
      const seen = [];
      for (let index = 1; index <= total; index++) seen.push(...planShard(SUITES, { index, total }));
      assert.deepEqual([...seen].sort(), [...SUITES].sort());
    }
  });

  await check('the suite list has no duplicates, missing files or unlisted exclusives', () => {
    assert.equal(new Set(SUITES).size, SUITES.length);
    for (const file of SUITES) assert(fs.existsSync(path.join(__dirname, file)), file);
    for (const file of EXCLUSIVE) assert(SUITES.includes(file), file);
  });

  await check('a malformed shard or job count stops the run instead of skipping suites', () => {
    for (const args of [['--shard', '4/3'], ['--shard', '0/3'], ['--shard', 'x'], ['--shard'], ['--jobs', '0'], ['--jobs', 'many'], ['--sharp', '1/3']]) {
      assert.throws(() => parseRunnerArgs(args), undefined, args.join(' '));
    }
    assert.deepEqual(parseRunnerArgs(['--shard', '2/3', '--jobs', '4']), { shard: { index: 2, total: 3 }, jobs: 4 });
  });

  await check('suites share the job limit and an exclusive suite runs alone', async () => {
    const suites = ['a.js', 'b.js', 'c.js', 'd.js'].map(traced);
    const result = await run(suites, { jobs: 2 });
    assert.equal(result.ok, true); assert.equal(result.suitesRun, 4); assert.equal(result.passed, 4);
    assert.equal(mostAtOnce(), 2);
    fs.rmSync(path.join(dir, 'trace'));
    await run(suites, { jobs: 4, exclusive: suites });
    assert.equal(mostAtOnce(), 1);
  });

  await check('failing, silent, crashed and hung suites each fail the run', async () => {
    const good = suite('good.js', "console.log('3 passed, 0 failed')");
    for (const [name, source] of [
      ['fails.js', "console.log('2 passed, 1 failed')"],
      ['silent.js', ''],
      ['crashes.js', "console.log('5 passed, 0 failed'); process.exit(3)"],
      ['killed.js', "console.log('5 passed, 0 failed'); process.kill(process.pid, 'SIGKILL')"],
      ['hangs.js', "console.log('5 passed, 0 failed'); setInterval(() => {}, 1000)"]
    ]) {
      const result = await run([good, suite(name, source)], { jobs: 2, timeoutMs: 1500 });
      assert.equal(result.ok, false, name);
      assert.equal(result.suitesFailed, 1, name);
      assert(result.failures.some(failure => failure.includes(name.replace('.js', ''))), name);
    }
  });

  await check('a declared skip is counted, and an empty run is a failure', async () => {
    const skipped = await run([suite('skips.js', "console.log('SUITE SKIPPED: no fixtures')")]);
    assert.equal(skipped.ok, true); assert.equal(skipped.suitesSkipped, 1);
    assert.equal((await run([])).ok, false);
  });

  await check('the last summary counts, including the Node test runner format', () => {
    assert.equal(judgeSuite({ code: 0, output: '1 failed upload was retried\n4 passed, 0 failed' }).ok, true);
    assert.deepEqual(judgeSuite({ code: 0, output: 'ℹ pass 6\nℹ fail 0' }), { ok: true, passed: 6, failed: 0, skipped: false });
  });

  await check('a log line is never mistaken for a count', async () => {
    // A job id once read as "2887252 failed".
    const noisy = suite('noisy.js', "console.log('8 passed'); console.error('Background job b448537d4e90cabe02887252 failed: refused'); console.error('3 failed')");
    const result = await run([noisy]);
    assert.equal(result.ok, true); assert.equal(result.passed, 8);
    assert.equal(judgeSuite({ code: 0, output: '8 passed\njob b02887252 failed' }).ok, true);
  });

  await check('each suite has its own temporary directory, removed afterwards', async () => {
    const report = suite('tmp.js', "console.log('TMP ' + require('os').tmpdir()); console.log('1 passed, 0 failed')");
    const lines = [];
    await run([report, suite('tmp2.js', fs.readFileSync(path.join(dir, report), 'utf8'))], { jobs: 2, log: line => lines.push(line) });
    const used = lines.join('\n').match(/TMP \S+/g).map(line => line.slice(4));
    assert.equal(new Set(used).size, 2);
    for (const directory of used) assert.equal(fs.existsSync(directory), false);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
