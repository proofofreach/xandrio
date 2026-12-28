// Git's local identity and GitHub's server-side merge identity are independent.
// Publication always uses the release account, even in a checkout with overrides.
export const PUBLIC_NAME = 'ProofOfReach';
export const PUBLIC_EMAIL = '212620013+proofofreach@users.noreply.github.com';

export function publicGitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: PUBLIC_NAME, GIT_AUTHOR_EMAIL: PUBLIC_EMAIL,
    GIT_COMMITTER_NAME: PUBLIC_NAME, GIT_COMMITTER_EMAIL: PUBLIC_EMAIL
  };
}

export function redactAddresses(message) {
  return message.replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}\b/gi, address =>
    address === PUBLIC_EMAIL || address === 'noreply@github.com' ? address : '[email removed]');
}

// Read raw identities (%ae / %ce), never mailmap aliases. Include every commit
// being published, but don't attribute older, unrelated history to this run.
export function assertPublicIdentities(git, range) {
  const records = git('log', '--format=%H%x00%ae%x00%ce%x00%an%n%cn%n%B%x00', range).split('\0');
  if (records.length < 5 || records.pop() !== '' || records.length % 4) {
    throw new Error('Could not verify public commit identities.');
  }
  for (let i = 0; i < records.length; i += 4) {
    const [sha, author, committer, attribution] = records.slice(i, i + 4);
    if (author !== PUBLIC_EMAIL || ![PUBLIC_EMAIL, 'noreply@github.com'].includes(committer) ||
        redactAddresses(attribution) !== attribution) {
      throw new Error('Public commit ' + sha.trim().slice(0, 12) + ' failed the no-reply identity check.');
    }
  }
}

export function assertPublicMerge(git, revision) {
  assertPublicIdentities(git, `${revision}^1..${revision}`);
}
