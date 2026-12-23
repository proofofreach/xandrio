/**
 * Test runner: every suite in suites.js, several at a time.
 *
 * Run:  node test/run-all.js [--shard i/n] [--jobs n]
 */
const path = require('node:path');
const { parseRunnerArgs, planShard, runSuites } = require('../scripts/lib/suite-runner');
const { SUITES, EXCLUSIVE } = require('./suites');

(async () => {
  const { shard, jobs } = parseRunnerArgs(process.argv.slice(2));
  const suites = planShard(SUITES, shard);
  const startedAt = Date.now();
  console.log(`Xandrio tests: ${suites.length} of ${SUITES.length} suites (shard ${shard.index}/${shard.total}), ${jobs} at a time`);
  const result = await runSuites({ suites, exclusive: EXCLUSIVE, directory: __dirname, cwd: path.join(__dirname, '..'), jobs });

  const slowest = result.timings.sort((a, b) => b.seconds - a.seconds).slice(0, 10);
  console.log(`\nSlowest: ${slowest.map(({ name, seconds }) => `${name} ${seconds.toFixed(0)}s`).join(', ')}`);
  console.log(`\nTOTAL: ${result.passed + result.failed} tests — ${result.passed} passed, ${result.failed} failed`);
  console.log(`Suites: ${result.suitesRun} run, ${result.suitesFailed} with failures, ${result.suitesSkipped} skipped, in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  if (result.failures.length) console.log(`Failed: ${result.failures.join(', ')}`);
  process.exitCode = result.ok ? 0 : 1;
})().catch(error => {
  console.error(`run-all error: ${error.message}`);
  process.exitCode = 1;
});
