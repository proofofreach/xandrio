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
    assert.equal(decide({}), 'ready');
    assert.equal(decide({ state: 'MERGED', mergeCommit: { oid: 'c' }, statusCheckRollup: green.slice(1) }), 'wait');
  });

  await check('any failed, cancelled or skipped required check stops the release at once', () => {
    for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']) {
      assert.equal(decide({ statusCheckRollup: [job('tests (2)', conclusion), ...green] }), 'failed', conclusion);
    }
    assert.equal(decide({ state: 'MERGED', mergeCommit: { oid: 'c' }, statusCheckRollup: [green[0], job('dependency-review', 'SKIPPED')] }), 'failed');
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

  const { mergeCheckedRelease } = await import(pathToFileURL(resolve(__dirname, '../scripts/release/merge-release.mjs')));
  const lost = () => Object.assign(new Error('gh'), { stderr: 'read: connection reset by peer' });
  const merge = (views, { requestMerge = () => {}, threads = 0 } = {}) => {
    const events = [];
    const run = { events };
    try {
      run.result = mergeCheckedRelease({
        release: { head: HEAD, prUrl: 'pr' },
        view: () => { events.push('view'); return views.length > 1 ? views.shift() : views[0]; },
        unresolvedThreads: () => threads,
        requestMerge: () => { events.push('merge'); requestMerge(views); },
        abandon: () => events.push('abandon'),
        sleep: () => {}
      });
    } catch (error) { run.error = error.message; }
    return run;
  };
  const mergedView = over => view({ state: 'MERGED', mergeCommit: { oid: 'c' }, ...over });

  await check('the merge is requested once, and only after every check has passed', () => {
    const running = view({ statusCheckRollup: [...green, job('tests (2)', '', 'IN_PROGRESS')] });
    const run = merge([running, running, view(), view(), mergedView()]);
    assert.equal(run.result, 'c');
    assert.deepEqual(run.events, ['view', 'view', 'view', 'merge', 'view', 'view']);
    assert.deepEqual(merge([view({ statusCheckRollup: [job('extra', 'FAILURE'), ...green] })]).events, ['view', 'abandon']);
    assert(!merge([view()], { threads: 1 }).events.includes('merge'));
  });

  await check('a merge whose answer was lost is recognised, and one that never arrived is asked again', () => {
    const arrived = merge([view()], { requestMerge(views) { views[0] = mergedView(); throw lost(); } });
    assert.equal(arrived.result, 'c');
    assert.equal(arrived.events.filter(event => event === 'merge').length, 1);
    const armed = merge([view(), view({ autoMergeRequest: {} }), mergedView()], { requestMerge() { throw lost(); } });
    assert.equal(armed.events.filter(event => event === 'merge').length, 1, 'an accepted request is not repeated');
    let attempts = 0;
    const repeated = merge([view()], { requestMerge(views) { if (++attempts === 1) throw lost(); views[0] = mergedView(); } });
    assert.equal(repeated.result, 'c');
    assert.equal(attempts, 2);
    assert.match(merge([view()], { requestMerge() { throw new Error('not permitted'); } }).error, /not permitted/);
  });

  await check('a pull request merged without its checks is not accepted', () => {
    const run = merge([mergedView({ statusCheckRollup: [green[0], job('dependency-review', 'SKIPPED')] })]);
    assert.match(run.error, /already merged; it is not deployed/);
    assert.deepEqual(run.events, ['view']);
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

  await check('the signed release checks every shard and media before accepting the tested commit', () => {
    const workflow = require('node:fs').readFileSync(resolve(__dirname, '../.github/workflows/docker-image.yml'), 'utf8');
    const job = name => {
      const start = workflow.indexOf(`\n  ${name}:\n`);
      assert.notEqual(start, -1, name);
      return workflow.slice(start + 1).split(/\n  [a-z][a-z-]*:\n/)[0];
    };
    const checks = job('source-checks');
    assert.match(checks, /needs: source-preflight/);
    assert.match(checks, /ref: \$\{\{ needs\.source-preflight\.outputs\.commit \}\}/);
    assert.doesNotMatch(checks, /continue-on-error/);
    const entries = checks.match(/shard: \[([^\]]+)\]/)[1].split(',').map(s => s.trim());
    const total = Number(checks.match(/npm test -- --shard "\$SHARD\/(\d+)"/)[1]);
    assert.deepEqual(entries, [...Array.from({ length: total }, (_, i) => String(i + 1)), 'media']);
    assert.match(checks, /if \[\[ "\$SHARD" == media \]\]; then\s+npm run verify:audio:ci\s+npm run test:browser\s+else/);
    const gate = job('verify-source');
    assert.match(gate, /needs: \[source-preflight, source-checks\]/);
    assert.match(gate, /if: always\(\)/);
    for (const id of ['source-preflight', 'source-checks']) {
      assert.ok(gate.includes(`needs.${id}.result != 'success'`), id);
    }
    assert.match(job('verify-local-engine-images'), /needs: verify-source/);
    assert.match(job('build-test-candidate'), /needs: \[verify-source, verify-local-engine-images\]/);
    assert.match(job('build-test-candidate'), /test "\$commit" = "\$VERIFIED_COMMIT"/);
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
