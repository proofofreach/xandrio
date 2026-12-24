/**
 * Merging the checked release commit, and finding it again to deploy it.
 *
 * Everything that reaches GitHub, git or the clock is passed in, so that every
 * outcome can be tested.
 */
import { isTransientGitHubFailure } from './github-retry.mjs';
import { releaseDecision } from './release-decision.mjs';

// The public repository deliberately omits these.
export const PUBLIC_EXCLUDED_PATHS = new Set(['AGENTS.md']);

// Paths where the published tree legitimately differs from the checkpoint are
// only the ones the public repository deliberately omits; anything else means
// work the checkpoint claims is published never actually shipped.
export function driftedPaths(diffOutput) {
  return String(diffOutput).split('\n').map(line => line.trim())
    .filter(filePath => filePath && !PUBLIC_EXCLUDED_PATHS.has(filePath));
}

/**
 * Ask for the merge only once every check has passed, then wait for it.
 * Returns the merge commit.
 */
export function mergeCheckedRelease({
  release, view, unresolvedThreads, requestMerge, abandon, sleep, now = Date.now, timeoutMs = 30 * 60 * 1000
}) {
  const deadline = now() + timeoutMs;
  let requested = false;
  while (now() < deadline) {
    try {
      const pullRequest = view();
      let decision = releaseDecision(pullRequest, { head: release.head });
      if (decision.action === 'ready') {
        decision = releaseDecision(pullRequest, { head: release.head, unresolvedThreads: unresolvedThreads() });
      }
      if (decision.action === 'merged') return decision.detail;
      if (decision.action === 'failed') {
        const merged = String(pullRequest.state).toUpperCase() === 'MERGED';
        if (!merged) abandon(`Public checks failed (${decision.detail}).`);
        throw new Error(`public checks failed${merged ? ' on a pull request that is already merged; it is not deployed' : ''}: ` +
          `${decision.detail}. See ${release.prUrl}/checks`);
      }
      if (decision.action === 'review') {
        throw new Error(`${release.prUrl} has ${decision.detail}. Resolve them and run the release again; its checks are kept.`);
      }
      if (!['ready', 'wait'].includes(decision.action)) {
        throw new Error(`${release.prUrl} cannot be released: ${decision.detail}`);
      }
      if (decision.action === 'ready' && !requested && !pullRequest.autoMergeRequest) {
        requestMerge();
        requested = true;
      }
    } catch (error) {
      // A lost answer says nothing about what GitHub did: look again. A merge
      // that went through is then seen as merged, never requested twice.
      if (!isTransientGitHubFailure(error)) throw error;
    }
    sleep(5000);
  }
  throw new Error(`timed out waiting for the public release to merge: ${release.prUrl}`);
}

/**
 * The public merge that published `source`. Not the tip of public main, which
 * may already hold a later commit that no release has tested.
 */
export function publishedRevision({ git, source, ref = 'public/main' }) {
  const marked = git('log', '--format=%H', '--fixed-strings', `--grep=Xandrio-Source-Commit: ${source}`, ref)
    .split('\n').filter(Boolean).at(-1);
  if (!marked) throw new Error(`${ref} does not record the source revision ${source}; wait for its protected merge`);
  const mainline = git('rev-list', '--first-parent', '--reverse', ref).split('\n').filter(Boolean);
  const descendants = new Set([marked,
    ...git('rev-list', '--ancestry-path', `${marked}..${ref}`).split('\n').filter(Boolean)]);
  const revision = mainline.find(sha => descendants.has(sha));
  if (!revision) throw new Error(`no commit on ${ref} publishes ${source}`);
  const differing = driftedPaths(git('diff', '--name-only', '--no-renames', revision, source));
  if (differing.length) {
    throw new Error(`${revision} is not the tested source; it differs in ${differing.length} file(s): ${differing.slice(0, 10).join(', ')}`);
  }
  return revision;
}

/** Refuse a revision unless the pull request that merged it passed its checks. */
export function assertRevisionChecked({ revision, pullRequests, view }) {
  const merged = pullRequests.find(entry => entry.merge_commit_sha === revision && entry.merged_at);
  if (!merged) throw new Error(`no merged pull request produced ${revision}`);
  const pullRequest = view(merged.html_url);
  const decision = releaseDecision(pullRequest, { head: pullRequest.headRefOid });
  if (decision.action !== 'merged' || decision.detail !== revision) {
    throw new Error(`${merged.html_url} does not prove ${revision}: ${decision.detail || 'its checks have not finished'}`);
  }
}
