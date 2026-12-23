#!/usr/bin/env node
/**
 * The single operator interface for a production release.
 *
 * The candidate is opened as a public PR that cannot merge yet, so GitHub's
 * checks and this machine's run at the same time. Only when both pass is that
 * exact commit merged, and only the merged revision is deployed to the VPS.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const MIRROR_SCRIPT = resolve(import.meta.dirname, 'check-source-mirror.mjs');
const TEST_SCRIPT = resolve(REPO_ROOT, 'test', 'run-all.js');
const BROWSER_SCRIPT = resolve(REPO_ROOT, 'scripts', 'smoke-browser.js');
const IMPORT_BENCHMARK_SCRIPT = resolve(REPO_ROOT, 'scripts', 'benchmark-import-reliability.js');
const SYNC_SCRIPT = resolve(import.meta.dirname, 'sync-public.mjs');
const DEPLOY_SCRIPT = resolve(import.meta.dirname, 'deploy-production.mjs');

function defaultRunPhase(_name, script, args) {
  execFileSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit'
  });
}

export function releaseProduction({
  deploymentArgs = [],
  runPhase = defaultRunPhase,
  log = console.log
} = {}) {
  const timings = [];
  const phase = (name, script, args = []) => {
    const startedAt = Date.now();
    log(`\n== ${name}`);
    runPhase(name, script, args);
    timings.push(`${name} ${Math.round((Date.now() - startedAt) / 1000)}s`);
  };

  // First, and before anything expensive: a release publishes through the
  // public repository and never touches the private one, so the mirror can fall
  // behind silently while every release still succeeds.
  phase('source-mirror', MIRROR_SCRIPT);
  phase('access', DEPLOY_SCRIPT, ['--preflight']);
  phase('open', SYNC_SCRIPT, ['--open']);
  try {
    phase('tests', TEST_SCRIPT);
    phase('browser', BROWSER_SCRIPT);
    phase('import-benchmark', IMPORT_BENCHMARK_SCRIPT, ['--candidate', 'HEAD']);
  } catch (error) {
    try {
      runPhase('withdraw', SYNC_SCRIPT, ['--abandon']);
    } catch (withdrawal) {
      log(`Could not close the release pull request: ${withdrawal.message}`);
    }
    throw error;
  }
  phase('publish', SYNC_SCRIPT, ['--finish']);
  phase('deploy', DEPLOY_SCRIPT, deploymentArgs);
  log(`\nRelease time: ${timings.join(', ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    releaseProduction({ deploymentArgs: process.argv.slice(2) });
  } catch (error) {
    console.error(`release-production error: ${error.message}`);
    process.exitCode = 1;
  }
}
