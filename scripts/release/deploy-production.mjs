#!/usr/bin/env node
/**
 * Promote the already-published public release to the production VPS.
 *
 * This command deliberately cannot deploy private-main-only work. It first
 * proves that private main is the durably published public-sync checkpoint
 * and that public history records that exact source revision, then runs the
 * VPS-local deploy script and verifies the deployed revision, systemd
 * service, and public health endpoint.
 *
 * Usage:
 *   npm run deploy:production -- --ssh-target user@host
 *
 * Configuration may also come from:
 *   XANDRIO_PROD_SSH_TARGET
 *   XANDRIO_PROD_DIR       (default: /opt/xandrio)
 *   XANDRIO_PROD_ORIGIN    (default: https://xandrio.xyz)
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { isTransientGitHubFailure, withGitHubRetry } from './github-retry.mjs';
import { assertRevisionChecked, publishedRevision } from './merge-release.mjs';
import { assertPublicMerge } from './public-identity.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

function fail(message) {
  throw new Error(`deploy-production error: ${message}`);
}

export function validateSshTarget(value) {
  const target = String(value || '').trim();
  if (!target) fail('missing --ssh-target or XANDRIO_PROD_SSH_TARGET');
  if (!/^[A-Za-z0-9_.:@-]+$/.test(target)) fail('SSH target contains unsafe characters');
  return target;
}

export function validateRemoteDir(value) {
  const directory = String(value || '').trim();
  if (!/^\/[A-Za-z0-9_./-]+$/.test(directory) || directory.includes('..')) {
    fail('production directory must be an absolute path without shell metacharacters');
  }
  return directory.replace(/\/+$/, '');
}

export function validateProductionOrigin(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    fail('production origin must be a valid HTTPS origin');
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    fail('production origin must be an HTTPS origin without a path, query, or fragment');
  }
  return url.origin;
}

export function assertPublicPromotionReady({
  checkpointRevision,
  sourceRevision,
  publicLog
}) {
  if (checkpointRevision !== sourceRevision) {
    fail('private main is ahead of the durable public-sync checkpoint; publish it first');
  }
  const sourceMarker = new RegExp(
    `^Xandrio-Source-Commit:\\s*${sourceRevision}$`,
    'mi'
  );
  if (!sourceMarker.test(String(publicLog || ''))) {
    fail('public/main does not record the checkpoint source revision; wait for its protected merge');
  }
}

export function assertDeploymentEvidence({
  publicRevision,
  deployedRevision,
  serviceState,
  healthStatus,
  healthRevision,
  readinessStatus,
  receipt
}) {
  if (!/^[0-9a-f]{40}$/i.test(publicRevision || '')) fail('public revision is invalid');
  if (deployedRevision !== publicRevision) {
    fail(`VPS revision ${deployedRevision || '(missing)'} does not match public/main ${publicRevision}`);
  }
  if (serviceState !== 'active') fail(`xandrio-web is ${serviceState || 'not active'}`);
  if (healthStatus < 200 || healthStatus >= 300) {
    fail(`external health check returned HTTP ${healthStatus || 'unknown'}`);
  }
  if (readinessStatus < 200 || readinessStatus >= 300) {
    fail(`external readiness check returned HTTP ${readinessStatus || 'unknown'}`);
  }
  // The revision on disk is read over SSH; this is the only check that asks
  // the running process what it is. Production reported null here for months
  // because nothing compared it against anything.
  if (healthRevision !== publicRevision) {
    fail(`the running service reports revision ${healthRevision || '(none)'}, not ${publicRevision}`);
  }
  if (receipt?.revision !== publicRevision || receipt?.status !== 'deployed' || receipt?.rolledBack) {
    fail('VPS deployment receipt does not prove a successful exact-revision deployment');
  }
  return {
    environment: 'production',
    revision: publicRevision,
    service: 'xandrio-web',
    serviceState,
    healthStatus,
    healthRevision,
    readinessStatus
  };
}

const shellQuote = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

const pause = milliseconds => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/**
 * Run a script on the server so that it always finishes there.
 *
 * Tied to one SSH session, a dropped connection could kill the script after
 * it switched versions and before it checked them, with nothing left to roll
 * back. Here the server owns the run, and this machine only starts it once and
 * then reads its log. Every step can be repeated after a lost connection.
 */
export function runDetachedDeployment({
  ssh,
  script,
  args,
  remoteDir,
  id = randomBytes(8).toString('hex'),
  write = text => process.stdout.write(text),
  log = message => console.log(message),
  sleep = pause,
  waitSeconds = 20,
  timeoutMs = 20 * 60 * 1000
}) {
  const directory = `${remoteDir}/deployments/run-${id}`;
  const reliably = run => withGitHubRetry(run, { attempts: 8, sleep, log });
  const bytes = Buffer.byteLength(script);

  // A cut-off upload must never run, so the size is checked before it counts.
  reliably(() => ssh(`set -e; mkdir -p ${directory}; cd ${directory}; cat > script.part; ` +
    `[ "$(wc -c < script.part)" -eq ${bytes} ]; mv script.part script`, script));
  // The detached process itself claims the run by linking its pid file into
  // place, which succeeds once: a repeated request cannot start a second run,
  // one that died before starting anything leaves no claim, and a claim always
  // names its process. Only a seen claim counts.
  reliably(() => ssh(`cd ${directory} || exit 1; [ -e pid ] || ` +
    `{ nohup bash -c 'echo $$ > pid.$$; ln pid.$$ pid 2>/dev/null || exit 0; bash script "$@" & echo $! > child; wait $!; echo $? > exit.part; mv exit.part exit' ` +
    `deploy ${args.map(shellQuote).join(' ')} >> log 2>&1 < /dev/null & }; ` +
    'for _ in $(seq 50); do [ -e pid ] && exit 0; sleep 0.1; done; ' +
    'echo "operation timed out: the deployment did not start" >&2; exit 1'));

  const deadline = Date.now() + timeoutMs;
  let offset = 0;
  let exitCode = null;
  while (exitCode === null) {
    if (Date.now() > deadline) {
      fail(`the deployment is still running on the server; its log is ${directory}/log`);
    }
    let answer;
    try {
      answer = ssh(`cd ${directory} || exit 1; ` +
        `for _ in $(seq ${Math.ceil(waitSeconds * 5)}); do [ -f exit ] && break; sleep 0.2; done; ` +
        'alive=no; for p in $(cat pid child 2>/dev/null); do kill -0 "$p" 2>/dev/null && alive=yes; done; ' +
        'state=$(cat exit 2>/dev/null || { [ $alive = yes ] && echo running || echo stopped; }); size=$(cat log 2>/dev/null | wc -c); ' +
        `echo "$state $((size))"; [ $((size)) -le ${offset} ] || tail -c +${offset + 1} log | head -c $((size - ${offset}))`);
    } catch (error) {
      if (!isTransientGitHubFailure(error)) throw error;
      log('Connection problem; the deployment continues on the server. Reconnecting...');
      sleep(3000);
      continue;
    }
    const headerEnd = answer.indexOf('\n');
    const [state, size] = answer.slice(0, headerEnd).split(' ');
    write(answer.slice(headerEnd + 1));
    offset = Number(size);
    if (state === 'stopped') fail(`the deployment stopped on the server without finishing; its log is ${directory}/log`);
    if (state !== 'running') exitCode = Number(state);
  }

  if (exitCode !== 0) fail(`the server-side deployment ended with exit code ${exitCode}; its log is ${directory}/log`);
  try {
    ssh(`cd ${directory} && rm -f script exit log pid pid.* child && cd .. && rmdir ${directory}`);
  } catch {
    log(`Left a finished run folder on the server: ${directory}`);
  }
}

function parseArgs(argv) {
  const option = (name, fallback = '') => {
    const index = argv.indexOf(name);
    return index === -1 ? fallback : argv[index + 1];
  };
  return {
    sshTarget: option('--ssh-target', process.env.XANDRIO_PROD_SSH_TARGET),
    remoteDir: option('--remote-dir', process.env.XANDRIO_PROD_DIR || '/opt/xandrio'),
    origin: option('--origin', process.env.XANDRIO_PROD_ORIGIN || 'https://xandrio.xyz'),
    dryRun: argv.includes('--dry-run'),
    preflight: argv.includes('--preflight')
  };
}

function run(binary, args, options = {}) {
  const output = execFileSync(binary, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    ...options
  });
  return typeof output === 'string' ? output.trim() : '';
}

// A connection that stops answering is given up after 20 seconds, so that a
// retry can replace it instead of waiting on a dead one.
const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
  '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=4'];

// Any HTTP answer is final; only a request that got none is repeated.
async function fetchReliably(url, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise(done => setTimeout(done, 2000));
    }
  }
}

const sshRunner = target => (command, input = '') => execFileSync('ssh', [...SSH_OPTIONS, target, command], {
  encoding: 'utf8',
  input,
  stdio: ['pipe', 'pipe', 'pipe'],
  maxBuffer: 64 * 1024 * 1024
});

async function main() {
  const config = parseArgs(process.argv.slice(2));
  const sshTarget = validateSshTarget(config.sshTarget);
  const remoteDir = validateRemoteDir(config.remoteDir);
  const origin = validateProductionOrigin(config.origin);

  const ssh = sshRunner(sshTarget);
  const retry = { sleep: pause, log: message => console.log(message) };
  const ask = command => withGitHubRetry(() => ssh(command), retry).trim();

  if (run('git', ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') {
    fail('production promotion must run from private main');
  }
  if (run('git', ['status', '--porcelain'])) {
    fail('working tree is not clean; commit or discard changes first');
  }
  const publicUrl = run('git', ['remote', 'get-url', 'public']);
  if (!/(^|[:/])ProofOfReach\/xandrio(?:\.git)?$/.test(publicUrl)) {
    fail(`public remote points to an unexpected repository: ${publicUrl}`);
  }

  // A release asks this first, so a lost login or an unreachable server costs
  // seconds instead of a whole verification run. It changes nothing.
  if (config.preflight) {
    run('gh', ['auth', 'status', '--hostname', 'github.com'], { stdio: ['ignore', 'ignore', 'inherit'] });
    ask(`test -d ${remoteDir}/.git && test -w ${remoteDir}/deployments`);
    console.log(`Release access confirmed: GitHub and ${origin}.`);
    return;
  }

  withGitHubRetry(() => run('git', ['fetch', 'public', 'main']), retry);
  const base = run('git', ['rev-parse', '--verify', 'refs/tags/public-sync-base']);
  assertPublicPromotionReady({
    checkpointRevision: base,
    sourceRevision: run('git', ['rev-parse', 'main']),
    publicLog: run('git', ['log', '--format=%B', 'public/main'])
  });

  // The merge that published this source, whatever has reached public main
  // since, and only if its own checks passed.
  const git = (...args) => run('git', args);
  const publicRevision = publishedRevision({ git, source: base });
  assertPublicMerge(git, publicRevision);
  const github = (...args) => JSON.parse(withGitHubRetry(() => run('gh', args), retry));
  assertRevisionChecked({
    revision: publicRevision,
    pullRequests: github('api', `repos/ProofOfReach/xandrio/commits/${publicRevision}/pulls`),
    view: url => github('pr', 'view', url, '--repo', 'ProofOfReach/xandrio',
      '--json', 'state,headRefOid,mergeCommit,statusCheckRollup')
  });
  if (config.dryRun) {
    console.log(JSON.stringify({
      environment: 'production',
      action: 'dry-run',
      sshTarget,
      remoteDir,
      origin,
      expectedRevision: publicRevision
    }, null, 2));
    return;
  }

  console.log(`Deploying ${publicRevision} to ${sshTarget}:${remoteDir}`);
  const deployScript = run('git', ['show', `${publicRevision}:scripts/deploy-prod.sh`]);
  runDetachedDeployment({
    ssh,
    script: `${deployScript}\n`,
    args: ['--root', remoteDir, '--origin', origin, publicRevision],
    remoteDir
  });

  const deployedRevision = ask(`cat ${remoteDir}/current/.xandrio-revision`);
  const serviceState = ask('systemctl is-active xandrio-web');
  const [healthResponse, readinessResponse] = await Promise.all([
    fetchReliably(`${origin}/health`),
    fetchReliably(`${origin}/ready`)
  ]);
  const receiptSource = ask(`cat ${remoteDir}/deployments/latest.json`);
  let remoteReceipt;
  try {
    remoteReceipt = JSON.parse(receiptSource);
  } catch {
    fail('VPS deployment receipt is not valid JSON');
  }
  let healthRevision = null;
  try {
    healthRevision = (await healthResponse.clone().json())?.runtimeRevision || null;
  } catch {
    healthRevision = null;
  }
  const receipt = assertDeploymentEvidence({
    publicRevision,
    deployedRevision,
    serviceState,
    healthStatus: healthResponse.status,
    healthRevision,
    readinessStatus: readinessResponse.status,
    receipt: remoteReceipt
  });

  console.log('Production deployment verified:');
  console.log(JSON.stringify({
    ...receipt,
    origin,
    host: sshTarget,
    verifiedAt: new Date().toISOString(),
    remoteReceipt
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
