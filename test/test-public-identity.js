#!/usr/bin/env node
// Run the actual publisher against two local bare remotes. No GitHub credentials,
// network access or user Git identity are needed.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const email = '212620013+proofofreach@users.noreply.github.com';
const root = mkdtempSync(join(tmpdir(), 'public-identity-'));
const source = join(root, 'source');
const publisher = join(source, 'scripts/release/sync-public.mjs');
const candidate = join(source, '.git/xandrio-release.json');
const env = {
  ...process.env, PATH: root + ':' + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Private Author', GIT_COMMITTER_NAME: 'Private Committer',
  GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  GITLEAKS_BIN: join(root, 'gitleaks'), GH_TOKEN: '', GITHUB_TOKEN: '', FIXTURE: root
};
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8', env, stdio: 'pipe' }).trim();
function publish(step, success = true) {
  const run = spawnSync(process.execPath, [publisher, step], { cwd: source, encoding: 'utf8', env, timeout: 30000 });
  const log = run.stdout + run.stderr;
  assert.equal(run.status === 0, success, log);
  assert.doesNotMatch(log, /@example\.invalid/i);
  return log;
}
let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('  ✓ ' + name);
    passed++;
  } catch (error) {
    console.error('  ✗ ' + name + ': ' + error.message);
    failed++;
  }
}
try {
  mkdirSync(source);
  git('init', '-qb', 'main');
  for (const remote of ['public', 'origin']) {
    git('init', '-q', '--bare', '-b', 'main', join(root, remote));
    git('remote', 'add', remote, join(root, remote));
  }
  cpSync(join(__dirname, '../scripts/release'), join(source, 'scripts/release'), { recursive: true });
  writeFileSync(join(source, '.gitleaks.toml'), '[extend]\nuseDefault = true\n');
  writeFileSync(env.GITLEAKS_BIN, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(root, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = name => process.env.FIXTURE + '/' + name;
fs.appendFileSync(file('calls'), JSON.stringify(args) + '\\n');
switch (args.slice(0, 2).join(' ')) {
  case 'pr list': console.log('[]'); break;
  case 'pr create': console.log('https://github.com/ProofOfReach/xandrio/pull/1'); break;
  case 'api graphql': console.log(0); break;
  case 'pr view': {
    const { head } = JSON.parse(fs.readFileSync('.git/xandrio-release.json'));
    const oid = fs.existsSync(file('merged')) && fs.readFileSync(file('merged'), 'utf8');
    console.log(JSON.stringify({
      state: oid ? 'MERGED' : 'OPEN', mergeCommit: oid ? { oid } : null, headRefOid: head,
      statusCheckRollup: ['verify', 'dependency-review'].map(name => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' }))
    }));
    break;
  }
  case 'pr merge': console.error('fixture refused the merge'); process.exit(1);
  default:
    if (args[0] === 'api' && args[1].endsWith('/pulls')) {
      console.log(JSON.stringify([{ merged_at: 'now', merge_commit_sha: fs.readFileSync(file('merged'), 'utf8'), html_url: 'pr' }]));
      break;
    }
    throw Error('Unexpected gh operation');
}
`, { mode: 0o700 });
  git('add', '.');
  git('commit', '-qm', 'existing public history');
  git('push', '-q', 'public', 'main');
  git('tag', 'public-sync-base');
  git('push', '-q', 'origin', 'public-sync-base');
  const base = git('rev-parse', 'HEAD');
  const calls = () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const readCandidate = () => JSON.parse(readFileSync(candidate));
  const identities = head => git('log', '--format=%an|%ae|%cn|%ce', base + '..' + head);
  const expected = ['ProofOfReach', email, 'ProofOfReach', email].join('|');
  writeFileSync(join(source, 'file'), 'initial\n');
  git('add', 'file');
  git('commit', '-qm', 'First change\n\nSigned-off-by: Person <private@example.invalid>');
  writeFileSync(join(source, 'file'), 'published\n');
  git('add', 'file');
  git('commit', '-qm', 'Contact reviewer@example.invalid for testing');
  check('cherry-picks and public PR text omit private metadata even with local overrides', () => {
    publish('--open');
    const { head } = readCandidate();
    assert.equal(identities(head), [expected, expected].join('\n'));
    assert.doesNotMatch(git('log', '--format=%B', base + '..' + head), /@example\.invalid/);
    assert.doesNotMatch(JSON.stringify(calls()), /@example\.invalid/);
  });
  check('the protected merge pins both the checked head and the no-reply author, with no fallback', () => {
    const log = publish('--finish', false);
    assert.match(log, /fixture refused/);
    const merges = calls().filter(args => args[1] === 'merge');
    assert.equal(merges.length, 1);
    const [args] = merges;
    assert.equal(args[args.indexOf('--match-head-commit') + 1], readCandidate().head);
    assert.equal(args[args.indexOf('--author-email') + 1], email);
    assert(!args.includes('--admin'));
    assert.equal(git('rev-parse', 'public-sync-base'), base);
  });
  const { head } = readCandidate();
  function mergeWith(author, committer) {
    const oid = execFileSync('git', ['commit-tree', head + '^{tree}', '-p', base, '-p', head, '-m', 'Merge'], {
      cwd: source, encoding: 'utf8', env: { ...env, GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_EMAIL: committer }
    }).trim();
    git('push', '-q', '--force', 'public', oid + ':refs/heads/main');
    writeFileSync(join(root, 'merged'), oid);
  }
  check('recovery rejects a private server author or committer before moving either checkpoint', () => {
    for (const [author, committer] of [['leak@example.invalid', 'noreply@github.com'], [email, 'leak@example.invalid']]) {
      mergeWith(author, committer);
      assert.match(publish('--finish', false), /no-?reply/i);
      assert.equal(git('rev-parse', 'public-sync-base'), base);
      assert.equal(git('ls-remote', 'origin', 'refs/tags/public-sync-base').split(/\s/)[0], base);
    }
  });
  check('a verified GitHub merge recovers, and a merged source gets a no-reply snapshot', () => {
    mergeWith(email, 'noreply@github.com');
    publish('--finish');
    assert.equal(git('rev-parse', 'public-sync-base'), git('rev-parse', 'main'));
    git('checkout', '-qb', 'feature');
    git('commit', '-q', '--allow-empty', '-m', 'feature');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature');
    publish('--open');
    assert.equal(git('show', '-s', '--format=%an|%ae|%cn|%ce', readCandidate().head), expected);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
