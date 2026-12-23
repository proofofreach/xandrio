'use strict';
// Runs test suites as separate processes, several at a time. A suite passes
// only when it exits 0 and reports at least one pass and no failure, or says
// SUITE SKIPPED. Anything else fails the run.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 120_000;

function defaultJobs(cpus = os.availableParallelism()) {
  return Math.max(1, Math.min(6, Math.floor(cpus * 0.6)));
}

function parseRunnerArgs(argv) {
  const options = { shard: { index: 1, total: 1 }, jobs: defaultJobs() };
  for (let index = 0; index < argv.length; index += 2) {
    const [name, value] = [argv[index], argv[index + 1]];
    if (name === '--shard') {
      const match = /^(\d+)\/(\d+)$/.exec(value || '');
      const shard = match && { index: Number(match[1]), total: Number(match[2]) };
      if (!shard || shard.index < 1 || shard.index > shard.total) throw new Error(`--shard needs i/n with 1 <= i <= n, not ${value}`);
      options.shard = shard;
    } else if (name === '--jobs') {
      if (!/^[1-9]\d*$/.test(value || '')) throw new Error(`--jobs needs a positive whole number, not ${value}`);
      options.jobs = Number(value);
    } else {
      throw new Error(`Unknown option: ${name}`);
    }
  }
  return options;
}

// Neighbours in the list are alike, so dealing them out balances the shards.
function planShard(suites, { index, total }) {
  return suites.filter((_, position) => position % total === index - 1);
}

// The LAST count on stdout is the suite's summary; an earlier one may be a
// log line. An id that happens to end in digits is not a count.
function lastCount(output, word) {
  const matches = [...output.matchAll(new RegExp(`(?<!\\w)(\\d+)\\s+${word}`, 'g'))];
  if (matches.length) return Number(matches.at(-1)[1]);
  const nativeWord = word === 'passed' ? 'pass' : 'fail';
  const native = [...output.matchAll(new RegExp(`^(?:#|ℹ) ${nativeWord} (\\d+)$`, 'gm'))];
  return native.length ? Number(native.at(-1)[1]) : 0;
}

function judgeSuite({ code, output }) {
  const passed = lastCount(output, 'passed');
  const failed = lastCount(output, 'failed');
  const skipped = code === 0 && failed === 0 && /SUITE SKIPPED/.test(output);
  return { ok: code === 0 && failed === 0 && (passed > 0 || skipped), passed, failed, skipped };
}

function killGroup(child) {
  // The suite leads its own process group, so its servers and browsers go too.
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

function runSuite(file, { directory, cwd, timeoutMs, running }) {
  const startedAt = Date.now();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-'));
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(directory, file)], {
      cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: temporary }
    });
    running.add(child);
    const chunks = [];
    const reported = [];
    let timedOut = false;
    child.stdout.on('data', chunk => { chunks.push(chunk); reported.push(chunk); });
    child.stderr.on('data', chunk => chunks.push(chunk));
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    const finish = code => {
      clearTimeout(timer);
      running.delete(child);
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
      const output = Buffer.concat(chunks).toString('utf8') + (timedOut ? `\nTimed out after ${timeoutMs / 1000}s` : '');
      resolve({ file, output, seconds: (Date.now() - startedAt) / 1000, ...judgeSuite({ code: timedOut ? 1 : code, output: Buffer.concat(reported).toString('utf8') }) });
    };
    child.on('error', error => { chunks.push(Buffer.from(String(error))); });
    child.on('close', code => finish(code ?? 1));
  });
}

async function runSuites({ suites, exclusive = [], directory, cwd, jobs = defaultJobs(), timeoutMs = DEFAULT_TIMEOUT_MS, log = console.log }) {
  const totals = { ok: false, suitesRun: 0, suitesFailed: 0, suitesSkipped: 0, passed: 0, failed: 0, failures: [], timings: [] };
  const running = new Set();
  const stop = signal => { for (const child of running) killGroup(child); process.exit(signal === 'SIGINT' ? 130 : 143); };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);

  const settle = result => {
    const name = result.file.replace(/^test-/, '').replace(/\.js$/, '');
    totals.suitesRun += 1;
    totals.passed += result.passed;
    totals.failed += result.ok ? 0 : Math.max(1, result.failed);
    if (result.skipped) totals.suitesSkipped += 1;
    if (!result.ok) { totals.suitesFailed += 1; totals.failures.push(name); }
    totals.timings.push({ name, seconds: result.seconds });
    const body = result.output.split('\n').filter(line => line.trim()).map(line => `│ ${line}`);
    const verdict = !result.ok ? `❌ ${name}: FAILED (${result.passed} passed, ${result.failed || '?'} failed)`
      : result.skipped ? `⚠️  ${name}: SKIPPED (no fixtures available)` : `✅ ${name}: ${result.passed} passed`;
    log([`\n┌─── Suite: ${name} ───────────────────────────`, ...body, `└─── ${verdict} (${result.seconds.toFixed(1)}s)`].join('\n'));
  };
  const drain = async (queue, width) => {
    const pending = [...queue];
    await Promise.all(Array.from({ length: Math.min(width, pending.length) }, async () => {
      while (pending.length) settle(await runSuite(pending.shift(), { directory, cwd, timeoutMs, running }));
    }));
  };

  try {
    await drain(suites.filter(file => !exclusive.includes(file)), jobs);
    await drain(suites.filter(file => exclusive.includes(file)), 1);
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
  totals.ok = totals.suitesRun === suites.length && suites.length > 0 && totals.suitesFailed === 0;
  return totals;
}

module.exports = { defaultJobs, judgeSuite, parseRunnerArgs, planShard, runSuites };
