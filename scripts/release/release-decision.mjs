/**
 * What to do about a release pull request, from one look at it.
 *
 * Kept free of side effects so every outcome can be tested directly.
 */
export const REQUIRED_CHECKS = ['verify', 'dependency-review'];
const GOOD = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

function checkResult(entry) {
  if (entry.__typename === 'StatusContext') {
    const state = String(entry.state || '').toUpperCase();
    return { name: entry.context, done: !['PENDING', 'EXPECTED'].includes(state), conclusion: state };
  }
  return {
    name: entry.name,
    done: String(entry.status || '').toUpperCase() === 'COMPLETED',
    conclusion: String(entry.conclusion || '').toUpperCase()
  };
}

export function releaseDecision(view, { head, unresolvedThreads = 0 }) {
  if (view.headRefOid !== head) return { action: 'changed', detail: `its head is ${view.headRefOid}, not ${head}` };
  const state = String(view.state || '').toUpperCase();
  if (state === 'CLOSED') return { action: 'closed', detail: 'it was closed without merging' };

  const checks = (view.statusCheckRollup || []).map(checkResult);
  // A skipped check satisfies branch protection, but proves nothing.
  const failed = checks.filter(check => check.done &&
    (!GOOD.has(check.conclusion) || (REQUIRED_CHECKS.includes(check.name) && check.conclusion !== 'SUCCESS')));
  if (failed.length) return { action: 'failed', detail: failed.map(check => `${check.name}: ${check.conclusion}`).join(', ') };

  const settled = checks.every(check => check.done) &&
    REQUIRED_CHECKS.every(name => checks.some(check => check.name === name));
  if (!settled) return { action: 'wait' };
  // A merge is accepted on the same evidence as an open pull request.
  if (state === 'MERGED') return view.mergeCommit?.oid ? { action: 'merged', detail: view.mergeCommit.oid } : { action: 'wait' };
  if (unresolvedThreads > 0) return { action: 'review', detail: `${unresolvedThreads} unresolved review thread(s)` };
  return { action: 'ready' };
}
