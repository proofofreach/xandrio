#!/usr/bin/env node
/**
 * Sync development commits to the public repository.
 *
 * Publishes commits after the durable public-sync-base checkpoint,
 * using the final tree delta when the source range contains a merge,
 * scrubs tool/AI attribution lines from the commit messages, records the
 * private source SHA, secret-scans the resulting branch with the pinned
 * Gitleaks wrapper, then pushes it, opens a PR, and merges it once the
 * required status checks pass.
 *
 * A release runs this in two steps, so that GitHub checks the candidate while
 * the operator's machine does. --open publishes the candidate without arming
 * its merge. --finish merges that exact commit, and records it as published
 * only when the merged tree is the tested one. --abandon closes it. Without a
 * step, --open and --finish run together.
 *
 * Only `main` may publish: features are proven on the trunk before they
 * reach the public repository (see docs/DEPLOYMENT_TOPOLOGY.md). Passing
 * a different --source requires the explicit --allow-source override.
 *
 * Usage:
 *   node scripts/release/sync-public.mjs [--source <branch>] [--remote public]
 *     [--target main] [--open | --finish | --abandon] [--dry-run] [--allow-source]
 *
 * A dry run fetches, but changes neither repository.
 * --no-merge is the older name of --open. An unknown argument stops the run.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { stagePublicSnapshot } from './public-snapshot.mjs';
import { assertPublicIdentities, assertPublicMerge, publicGitEnv, PUBLIC_EMAIL, redactAddresses } from './public-identity.mjs';
import { openPullRequestUrl, withGitHubRetry } from './github-retry.mjs';
import {
  assertRevisionChecked, driftedPaths, mergeCheckedRelease, publishedRevision, PUBLIC_EXCLUDED_PATHS
} from './merge-release.mjs';

const args = process.argv.slice(2);
const has = flag => args.includes(flag);
const FLAGS = ['--open', '--no-merge', '--finish', '--abandon', '--dry-run', '--allow-source'];
const OPTIONS = ['--source', '--remote', '--target', '--private-remote'];
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REMOTE = opt('--remote', 'public');
const TARGET = opt('--target', 'main');
const PRIVATE_REMOTE = opt('--private-remote', 'origin');
const DRY_RUN = has('--dry-run');
const STEPS = ['--open', '--finish', '--abandon'].filter(step => has(step) || (step === '--open' && has('--no-merge')));

const PUBLIC_REPO = 'ProofOfReach/xandrio';
const GH_ATTEMPTS = Number(process.env.XANDRIO_GH_ATTEMPTS || 6);

const git = (...a) => execFileSync('git', a, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
// Cherry-picks preserve the private author, even when user.email is safe.
function publicCommit(...args) {
  execFileSync('git', ['commit', ...args], { cwd: REPO_ROOT, env: publicGitEnv() });
}
const ghOnce = (...a) => execFileSync('gh', a, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
const retryOptions = () => ({ attempts: GH_ATTEMPTS, sleep, log: message => console.log(message) });
const gh = (...a) => withGitHubRetry(() => ghOnce(...a), retryOptions());
const gitRemote = (...a) => withGitHubRetry(() => git(...a), retryOptions());

function fail(message) {
  console.error(`sync-public error: ${message}`);
  process.exit(1);
}

const sleep = milliseconds => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

export function canAutoResolvePublicExclusions(paths) {
  return paths.length > 0 && paths.every(filePath => PUBLIC_EXCLUDED_PATHS.has(filePath));
}

// The candidate this checkout opened, kept beside the repository so a later
// step, or a retry after a lost connection, continues with the same one.
const RELEASE_FILE = resolve(REPO_ROOT, git('rev-parse', '--git-common-dir'), 'xandrio-release.json');

function readRelease() {
  try {
    return JSON.parse(readFileSync(RELEASE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

const VIEW_FIELDS = 'state,headRefOid,mergeStateStatus,mergeCommit,autoMergeRequest,statusCheckRollup';
const viewPullRequest = prUrl => JSON.parse(gh('pr', 'view', prUrl, '--repo', PUBLIC_REPO, '--json', VIEW_FIELDS));

function countUnresolvedThreads(prUrl) {
  const [owner, name] = PUBLIC_REPO.split('/');
  return Number(gh('api', 'graphql',
    '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}}}}}',
    '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${prUrl.split('/').pop()}`,
    '--jq', '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)] | length'));
}

// Close a candidate that must not ship. Its check results stay readable.
function abandonRelease(reason) {
  const release = readRelease();
  if (!release) return;
  if (viewPullRequest(release.prUrl).state === 'OPEN') {
    gh('pr', 'close', release.prUrl, '--repo', PUBLIC_REPO, '--delete-branch', '--comment', reason);
    console.log(`Closed ${release.prUrl}: ${reason}`);
  }
  rmSync(RELEASE_FILE, { force: true });
}

// The published tree is the tested one, apart from the deliberate exclusions.
function assertSameTree(revision, source) {
  const differing = driftedPaths(git('diff', '--name-only', '--no-renames', revision, source));
  if (differing.length) {
    throw new Error(`${revision} is not the tested source; it differs in ${differing.length} file(s): ${differing.slice(0, 10).join(', ')}`);
  }
}

// Attribution lines that must never reach the public history: session
// trailers, co-author credits for AI tools, and generated-with banners.
const ATTRIBUTION_TRAILER = /^(claude-session|co-authored-by|generated[- ]with|generated[- ]by|coded[- ]by|assisted[- ]by)\b/i;
const ATTRIBUTION_CONTENT = /(claude\.ai\/code|noreply@anthropic\.com|anthropic\.com\/claude|🤖)/i;

export function scrubMessage(message) {
  const lines = String(message).split('\n').filter(line =>
    !ATTRIBUTION_TRAILER.test(line.trim()) && !ATTRIBUTION_CONTENT.test(line));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const scrubbed = redactAddresses(lines.join('\n').trim());
  return scrubbed ? `${scrubbed}\n` : 'sync: publish development changes\n';
}

export function publicationMessage(message, sourceSha) {
  return `${scrubMessage(message).trim()}\n\nXandrio-Source-Commit: ${sourceSha}\n`;
}

export function publishedSourceCommits(logMessages) {
  return new Set(
    [...String(logMessages).matchAll(/^Xandrio-Source-Commit:\s*([0-9a-f]{40})$/gmi)]
      .map(match => match[1].toLowerCase())
  );
}

// Sync branches outlive their pull requests: delete-branch-on-merge only fires
// on a merge, so every closed-unmerged sync left one behind for good. Prune
// the finished ones, and never a branch that is still open or that no pull
// request claims -- that one may belong to a run happening right now.
function pruneFinishedSyncBranches() {
  let branches = [];
  try {
    branches = git('ls-remote', '--heads', REMOTE, 'refs/heads/sync/*')
      .split('\n').filter(Boolean)
      .map(line => line.split('\t')[1]?.replace('refs/heads/', ''))
      .filter(Boolean);
  } catch {
    return;
  }
  for (const stale of branches) {
    let states;
    try {
      states = JSON.parse(gh('pr', 'list', '--repo', PUBLIC_REPO, '--head', stale,
        '--state', 'all', '--json', 'state') || '[]')
        .map(entry => String(entry.state || '').toUpperCase());
    } catch {
      continue;
    }
    if (!states.length || states.includes('OPEN')) continue;
    try {
      git('push', REMOTE, '--delete', stale);
      console.log(`Pruned finished sync branch ${stale}.`);
    } catch (error) {
      console.warn(`Could not prune ${stale}: ${error.message}`);
    }
  }
}

// `gh pr create` can open the pull request and still report a transport
// failure, so a blind retry hits "already exists" and abandons a verified
// release. Every attempt asks whether the branch already has one first.
function createOrReusePullRequest({ branch, title, body }) {
  return withGitHubRetry(() => {
    const existing = openPullRequestUrl(ghOnce(
      'pr', 'list', '--repo', PUBLIC_REPO, '--head', branch,
      '--state', 'open', '--json', 'url,state'
    ));
    if (existing) {
      console.log(`Reusing the pull request already open for ${branch}.`);
      return existing;
    }
    return ghOnce('pr', 'create', '--repo', PUBLIC_REPO,
      '--base', TARGET, '--head', branch, '--title', title, '--body', body);
  }, retryOptions());
}

function persistCheckpoint(sha) {
  git('tag', '-f', 'public-sync-base', sha);
  gitRemote('push', '--force', PRIVATE_REMOTE, 'refs/tags/public-sync-base');
}

for (let index = 0; index < args.length; index += 1) {
  if (OPTIONS.includes(args[index]) && args[index + 1] && !args[index + 1].startsWith('--')) index += 1;
  else if (!FLAGS.includes(args[index])) fail(`unknown or incomplete argument '${args[index]}'`);
}
if (STEPS.length > 1) fail(`choose one of ${STEPS.join(', ')}`);
if (STEPS[0] === '--abandon') {
  if (DRY_RUN) console.log(`Would close ${readRelease()?.prUrl || 'nothing: no release is open'}.`);
  else abandonRelease('Withdrawn: a release check failed before publication.');
  process.exit(0);
}

const startBranch = git('rev-parse', '--abbrev-ref', 'HEAD');
const source = opt('--source', startBranch);

// Publishing bypassing the trunk is how the public repo once drifted ahead
// of main; only proven (merged-to-main) work may sync out.
if (source !== 'main' && !has('--allow-source')) {
  fail(`source branch is '${source}' but only 'main' may publish; ` +
    'merge to main first, or pass --allow-source for a deliberate exception');
}

if (git('status', '--porcelain')) fail('working tree is not clean; commit or stash first');
gitRemote('fetch', REMOTE, TARGET);
if (!DRY_RUN) pruneFinishedSyncBranches();

// The public history is periodically re-rooted (squashed), so patch-id
// comparison alone would resurrect ancient commits. The public-sync-base tag
// marks the last dev commit whose tree is already published; only commits
// after it are candidates.
let baseLimit = '';
try {
  baseLimit = git('rev-parse', '--verify', 'refs/tags/public-sync-base');
} catch {
  try {
    git('fetch', PRIVATE_REMOTE, 'refs/tags/public-sync-base:refs/tags/public-sync-base');
    baseLimit = git('rev-parse', '--verify', 'refs/tags/public-sync-base');
  } catch {
    fail('missing public-sync-base tag locally and on the private remote');
  }
}

// A completed public merge can outlive the local process that initiated it.
// Source-SHA trailers let a retry repair a stale checkpoint without replaying
// commits whose public patches legitimately differ (for example AGENTS.md is
// deliberately excluded from the public repository).
const afterCheckpoint = git('rev-list', '--reverse', `${baseLimit}..${source}`)
  .split('\n').filter(Boolean);
const published = publishedSourceCommits(
  git('log', '--format=%B', `${REMOTE}/${TARGET}`)
);
let recoveredCheckpoint = baseLimit;
for (const sha of afterCheckpoint) {
  if (published.has(sha.toLowerCase())) recoveredCheckpoint = sha;
}
if (recoveredCheckpoint !== baseLimit) {
  // A retry may first observe the server's merge here, before --finish.
  const revision = publishedRevision({ git, source: recoveredCheckpoint, ref: `${REMOTE}/${TARGET}` });
  assertPublicMerge(git, revision);
  if (!DRY_RUN) persistCheckpoint(recoveredCheckpoint);
  baseLimit = recoveredCheckpoint;
  console.log(`Recovered public-sync-base at ${git('rev-parse', '--short', baseLimit)}.`);
}

// The checkpoint is a claim, not evidence. It once got seeded at the current
// head, silently asserting that two unpublished commits had already shipped;
// because it only ever moves forward they became invisible and the public tree
// drifted 2020 lines behind the commit it pointed at. Verify the claim against
// the only thing that can falsify it — the published tree itself.
const drifted = driftedPaths(git(
  'diff', '--name-only', `${REMOTE}/${TARGET}`, baseLimit
));
if (drifted.length) {
  fail(`${REMOTE}/${TARGET} does not match public-sync-base ` +
    `(${git('rev-parse', '--short', baseLimit)}); it differs in ` +
    `${drifted.length} file(s): ${drifted.slice(0, 10).join(', ')}` +
    `${drifted.length > 10 ? ', ...' : ''}. Publish the missing work before syncing.`);
}

// The checkpoint is authoritative. Patch IDs are not: excluding a private-only
// file changes the patch ID even when the public projection merged correctly.
const pending = git('rev-list', '--reverse', `${baseLimit}..${source}`)
  .split('\n').filter(Boolean);
if (!pending.length) {
  // It may have merged while nothing was watching. That makes it published,
  // which the checkpoint records so that a fix can follow it, but it is only
  // finished if its checks passed.
  if (!DRY_RUN && STEPS[0] === '--finish') {
    try {
      const revision = publishedRevision({ git, source: baseLimit, ref: `${REMOTE}/${TARGET}` });
      assertPublicMerge(git, revision);
      assertRevisionChecked({
        revision,
        pullRequests: JSON.parse(gh('api', `repos/${PUBLIC_REPO}/commits/${revision}/pulls`)),
        view: viewPullRequest
      });
    } catch (error) {
      fail(error.message);
    }
  }
  if (!DRY_RUN) rmSync(RELEASE_FILE, { force: true });
  console.log(`Nothing to sync: ${source} matches the durable public checkpoint.`);
  process.exit(0);
}
console.log(`Syncing ${pending.length} commit(s) from ${source} to ${REMOTE}/${TARGET}:`);
for (const sha of pending) console.log(`  ${scrubMessage(git('log', '-1', '--format=%h %s', sha)).trim()}`);
if (DRY_RUN) process.exit(0);

const sourceSha = git('rev-parse', source);

// A retry continues with its own open candidate, and the checks that already
// ran on it, while that is still this source on top of the current public main.
function reusableRelease() {
  const release = readRelease();
  if (!release || release.source !== sourceSha) return null;
  const view = viewPullRequest(release.prUrl);
  if (view.state !== 'OPEN' || view.headRefOid !== release.head) return null;
  try {
    git('merge-base', '--is-ancestor', `${REMOTE}/${TARGET}`, release.head);
  } catch {
    return null;
  }
  assertPublicIdentities(git, `${REMOTE}/${TARGET}..${release.head}`);
  return release;
}

function openRelease() {
  const open = reusableRelease();
  if (open) {
    console.log(`Continuing with ${open.prUrl}.`);
    return;
  }
  abandonRelease('Superseded by a newer release candidate.');

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const branch = `sync/${stamp}`;
  git('checkout', '-b', branch, `${REMOTE}/${TARGET}`);

  // A branch pushed without a PR is invisible: nothing references it and
  // delete-branch-on-merge never applies, so every failed run left one behind.
  let pushedBranch = null;
  let prOpened = false;

  try {
    const containsMerge = Boolean(git('rev-list', '--merges', `${baseLimit}..${source}`));
    if (containsMerge) {
      stagePublicSnapshot({ repository: REPO_ROOT, base: baseLimit, source, excludedPaths: [...PUBLIC_EXCLUDED_PATHS] });
      publicCommit('--allow-empty', '-m', publicationMessage('Sync merged development changes', git('rev-parse', source)));
    } else {
      for (const sha of pending) {
        try {
          git('cherry-pick', '--allow-empty', sha);
        } catch (err) {
          const conflicts = git('diff', '--name-only', '--diff-filter=U')
            .split('\n').filter(Boolean);
          if (canAutoResolvePublicExclusions(conflicts)) {
            for (const filePath of conflicts) git('rm', '--ignore-unmatch', '--', filePath);
            git('cherry-pick', '--continue');
            console.log(`Preserved public exclusion for: ${conflicts.join(', ')}`);
          } else {
            git('cherry-pick', '--abort');
            throw new Error(`cherry-pick of ${sha.slice(0, 7)} conflicts with ${REMOTE}/${TARGET}; resolve manually (${err.message})`);
          }
        }
        publicCommit('--amend', '--reset-author', '--allow-empty', '--no-edit', '-m',
          publicationMessage(git('log', '-1', '--format=%B', sha), sha));
      }
    }

    assertSameTree(branch, sourceSha);
    assertPublicIdentities(git, `${REMOTE}/${TARGET}..${branch}`);

    // Secret-scan exactly what will be pushed: a single-branch clone whose
    // history is the public lineage plus the new commits.
    const scanDir = mkdtempSync(resolve(tmpdir(), 'xandrio-sync-scan-'));
    try {
      // The source repository contains the private-history public-sync-base tag.
      // Importing tags here makes the subsequent --all scan traverse history
      // that is not reachable from the public candidate.
      git('clone', '--quiet', '--single-branch', '--no-tags', '--branch', branch, REPO_ROOT, scanDir);
      execFileSync('node', [resolve(REPO_ROOT, 'scripts/release/scan-git-history.mjs'), '--repo', scanDir],
        { stdio: 'inherit' });
    } finally {
      rmSync(scanDir, { recursive: true, force: true });
    }

    const subject = scrubMessage(git('log', '-1', '--format=%s', pending[pending.length - 1])).trim();
    const body = ['Automated sync from the development branch.', '', 'Commits:',
      ...pending.map(sha => `- ${scrubMessage(git('log', '-1', '--format=%s', sha)).trim()}`)].join('\n');

    const head = git('rev-parse', branch);
    gitRemote('push', REMOTE, `${branch}:${branch}`);
    pushedBranch = branch;
    const prUrl = createOrReusePullRequest({ branch, title: subject, body });
    prOpened = true;
    console.log(`PR: ${prUrl}`);
    writeFileSync(RELEASE_FILE, JSON.stringify({ source: sourceSha, head, prUrl }));
  } finally {
    git('checkout', startBranch);
    git('branch', '-D', branch);
    if (pushedBranch && !prOpened) {
      try {
        git('push', REMOTE, '--delete', pushedBranch);
        console.log(`Removed orphaned remote branch ${pushedBranch}.`);
      } catch (error) {
        console.warn(`Could not remove orphaned remote branch ${pushedBranch}: ${error.message}`);
      }
    }
  }
}

function finishRelease() {
  const release = readRelease();
  if (release?.source !== sourceSha) fail(`no open release for ${sourceSha.slice(0, 7)}; run --open first`);
  assertPublicIdentities(git, `${REMOTE}/${TARGET}..${release.head}`);
  console.log(`Waiting for the public checks and the protected merge: ${release.prUrl}`);
  const merged = mergeCheckedRelease({
    release,
    view: () => viewPullRequest(release.prUrl),
    unresolvedThreads: () => countUnresolvedThreads(release.prUrl),
    requestMerge: () => ghOnce('pr', 'merge', '--repo', PUBLIC_REPO, '--auto', '--merge',
      '--match-head-commit', release.head, '--author-email', PUBLIC_EMAIL, release.prUrl),
    abandon: abandonRelease,
    sleep
  });
  gitRemote('fetch', REMOTE, TARGET);
  assertSameTree(merged, release.source);
  assertPublicMerge(git, merged);
  persistCheckpoint(release.source);
  rmSync(RELEASE_FILE, { force: true });
  console.log(`Public release merged at ${merged}; public-sync-base advanced to ${release.source.slice(0, 7)}.`);
}

try {
  if (STEPS[0] !== '--finish') openRelease();
  if (STEPS[0] !== '--open') finishRelease();
} catch (error) {
  fail(error.message);
}
