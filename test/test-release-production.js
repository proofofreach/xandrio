#!/usr/bin/env node
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');

let passed = 0;
let failed = 0;

async function check(name, callback) {
  try {
    await callback();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

(async () => {
  const release = await import(pathToFileURL(resolve(
    __dirname,
    '..',
    'scripts',
    'release',
    'release-production.mjs'
  )));

  const record = (failing = null) => {
    const phases = [];
    return { phases, runPhase(name, script, args) {
      phases.push({ name, script, args });
      if (name === failing) throw new Error(`${name} failed`);
    } };
  };

  await check('one release interface proves everything before it deploys', () => {
    const { phases, runPhase } = record();
    release.releaseProduction({ deploymentArgs: ['--dry-run'], runPhase, log() {} });
    assert.deepEqual(phases.map(({ name, script, args }) => [name, script.split('/').pop(), ...args]), [
      ['source-mirror', 'check-source-mirror.mjs'],
      ['access', 'deploy-production.mjs', '--preflight'],
      // GitHub's checks start here and run while this machine runs its own.
      ['open', 'sync-public.mjs', '--open'],
      ['tests', 'run-all.js'],
      ['browser', 'smoke-browser.js'],
      ['import-benchmark', 'benchmark-import-reliability.js', '--candidate', 'HEAD'],
      ['publish', 'sync-public.mjs', '--finish'],
      ['deploy', 'deploy-production.mjs', '--dry-run']
    ]);
  });

  await check('a failed local check withdraws the pull request and never publishes or deploys', () => {
    for (const failing of ['tests', 'browser', 'import-benchmark']) {
      const { phases, runPhase } = record(failing);
      assert.throws(() => release.releaseProduction({ runPhase, log() {} }), new RegExp(`${failing} failed`));
      const names = phases.map(phase => phase.name);
      assert.equal(names.at(-1), 'withdraw', failing);
      assert.deepEqual(phases.at(-1).args, ['--abandon']);
      assert(!names.includes('publish') && !names.includes('deploy'), failing);
    }
  });

  await check('a failure before or after the local checks stops there', () => {
    for (const failing of ['source-mirror', 'access', 'open', 'publish']) {
      const { phases, runPhase } = record(failing);
      assert.throws(() => release.releaseProduction({ runPhase, log() {} }), new RegExp(`${failing} failed`));
      assert.equal(phases.at(-1).name, failing);
    }
  });

  await check('a failed withdrawal still reports the check that failed', () => {
    assert.throws(() => release.releaseProduction({
      log() {},
      runPhase(name) { if (name === 'tests' || name === 'withdraw') throw new Error(`${name} failed`); }
    }), /tests failed/);
  });

  const { releaseDecision } = await import(pathToFileURL(resolve(__dirname, '../scripts/release/release-decision.mjs')));
  const HEAD = 'a'.repeat(40);
  const job = (name, conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion });
  const green = [job('verify', 'SUCCESS'), job('dependency-review', 'SUCCESS'), job('tests (1)', 'SUCCESS')];
  const view = over => ({ state: 'OPEN', headRefOid: HEAD, mergeStateStatus: 'BLOCKED', mergeCommit: null, statusCheckRollup: green, ...over });
  const decide = (over, threads = 0) => releaseDecision(view(over), { head: HEAD, unresolvedThreads: threads }).action;

  await check('the merge is awaited while a required check is missing or running', () => {
    assert.equal(decide({ statusCheckRollup: [] }), 'wait');
    assert.equal(decide({ statusCheckRollup: green.slice(1) }), 'wait');
    assert.equal(decide({ statusCheckRollup: [job('verify', '', 'IN_PROGRESS'), ...green.slice(1)] }), 'wait');
    assert.equal(decide({}), 'wait');
  });

  await check('any failed, cancelled or skipped required check stops the release at once', () => {
    for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']) {
      assert.equal(decide({ statusCheckRollup: [job('tests (2)', conclusion), ...green] }), 'failed', conclusion);
    }
    assert.equal(decide({ statusCheckRollup: [job('verify', 'SKIPPED'), ...green.slice(1)] }), 'failed');
    assert.equal(decide({ statusCheckRollup: [{ __typename: 'StatusContext', context: 'scan', state: 'ERROR' }, ...green] }), 'failed');
  });

  await check('only the exact commit that was checked can be released', () => {
    assert.equal(decide({ headRefOid: 'b'.repeat(40) }), 'changed');
    assert.equal(decide({ headRefOid: 'b'.repeat(40), state: 'MERGED', mergeCommit: { oid: 'c' } }), 'changed');
    assert.equal(decide({ state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) } }), 'merged');
    assert.equal(decide({ state: 'CLOSED' }), 'closed');
  });

  await check('an unanswered review comment is reported, not waited out', () => {
    assert.equal(decide({}, 2), 'review');
    assert.equal(decide({ statusCheckRollup: green.slice(1) }, 2), 'wait');
  });

  await check('the public workflow only reports verify when every job it stands for passed', () => {
    const workflow = require('node:fs').readFileSync(resolve(__dirname, '../.github/workflows/test.yml'), 'utf8');
    const jobs = [...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^  ([a-z][a-z-]*):$/gm)].map(match => match[1]);
    const verify = workflow.slice(workflow.indexOf('\n  verify:'));
    const needs = verify.match(/needs: \[([^\]]+)\]/)[1].split(',').map(name => name.trim());
    assert.deepEqual([...needs, 'verify', 'dependency-review'].sort(), [...jobs].sort(), 'a job is not covered by verify');
    // A skipped required check counts as a pass, so verify always runs and asks.
    assert.match(verify, /if: always\(\)/);
    assert.match(verify, /contains\(needs\.\*\.result, 'failure'\).*contains\(needs\.\*\.result, 'cancelled'\).*contains\(needs\.\*\.result, 'skipped'\)/s);
    const shards = workflow.match(/shard: \[([\d, ]+)\]/)[1].split(',').map(Number);
    const total = Number(workflow.match(/--shard \$\{\{ matrix\.shard \}\}\/(\d+)/)[1]);
    assert.deepEqual(shards, Array.from({ length: total }, (_, index) => index + 1), 'a shard is missing');
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
