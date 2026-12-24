#!/usr/bin/env node
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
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
  const deployment = await import(pathToFileURL(resolve(
    __dirname,
    '..',
    'scripts',
    'release',
    'deploy-production.mjs'
  )));

  await check('accepts bounded production connection settings', () => {
    assert.equal(deployment.validateSshTarget('deploy@203.0.113.10'), 'deploy@203.0.113.10');
    assert.equal(deployment.validateRemoteDir('/opt/xandrio/'), '/opt/xandrio');
    assert.equal(
      deployment.validateProductionOrigin('https://xandrio.xyz'),
      'https://xandrio.xyz'
    );
  });

  await check('rejects shell injection and non-origin production URLs', () => {
    assert.throws(() => deployment.validateSshTarget('root@host; reboot'), /unsafe/);
    assert.throws(() => deployment.validateRemoteDir('/opt/../root'), /absolute path/);
    assert.throws(
      () => deployment.validateProductionOrigin('https://xandrio.xyz/health'),
      /HTTPS origin/
    );
  });

  await check('requires an exact durable checkpoint recorded on public main', () => {
    const revision = 'a'.repeat(40);
    assert.throws(() => deployment.assertPublicPromotionReady({
      checkpointRevision: revision,
      sourceRevision: 'b'.repeat(40),
      publicLog: ''
    }), /ahead of the durable public-sync checkpoint/);
    assert.throws(() => deployment.assertPublicPromotionReady({
      checkpointRevision: revision,
      sourceRevision: revision,
      publicLog: ''
    }), /does not record/);
    assert.doesNotThrow(() => deployment.assertPublicPromotionReady({
      checkpointRevision: revision,
      sourceRevision: revision,
      publicLog: `Release\n\nXandrio-Source-Commit: ${revision}\n`
    }));
  });

  await check('requires matching VPS revision, active service, and external health', () => {
    const revision = 'a'.repeat(40);
    assert.deepEqual(deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), {
      environment: 'production',
      revision,
      service: 'xandrio-web',
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 200
    });
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: 'b'.repeat(40),
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /does not match/);
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'inactive',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /inactive/);
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 503,
      healthRevision: revision,
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /HTTP 503/);
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 503,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /readiness/);
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: revision,
      readinessStatus: 200,
      receipt: { status: 'rolled-back', revision, rolledBack: true }
    }), /receipt/);

    // The running process must name itself. Production answered null here for
    // months: the revision was only ever read off disk over SSH, so nothing
    // noticed that the service could not say what it was running.
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: null,
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /reports revision \(none\)/);
    // A stale process serving an older release passes every other check.
    assert.throws(() => deployment.assertDeploymentEvidence({
      publicRevision: revision,
      deployedRevision: revision,
      serviceState: 'active',
      healthStatus: 200,
      healthRevision: 'c'.repeat(40),
      readinessStatus: 200,
      receipt: { status: 'deployed', revision, rolledBack: false }
    }), /reports revision c{40}/);
  });
  await check('VPS deploy stages an exact revision under the checkout owner', () => {
    const scriptPath = resolve(__dirname, '..', 'scripts', 'deploy-prod.sh');
    const source = readFileSync(scriptPath, 'utf8');
    const syntax = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
    assert.match(source, /REPO_RUN=\(\)/);
    assert.match(source, /REPO_RUN=\(runuser -u "\$REPO_OWNER" --\)/);
    assert.match(source, /repo git -C "\$REPO_ROOT" fetch --tags origin main/);
    assert.match(source, /worktree add --detach "\$RELEASE_DIR" "\$REVISION"/);
    assert.match(source, /repo npm ci --omit=dev --prefix "\$RELEASE_DIR"/);
    assert.match(source, /\$SUDO systemctl restart "\$SERVICE"/);
  });

  await check('production deploy is locked, atomic, readiness-gated, and self-rolling-back', () => {
    const scriptPath = resolve(__dirname, '..', 'scripts', 'deploy-prod.sh');
    const source = readFileSync(scriptPath, 'utf8');
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'xandrio-deploy-test-'));
    const initialized = spawnSync('git', ['init', fixtureRoot], { encoding: 'utf8' });
    assert.equal(initialized.status, 0, initialized.stderr);
    let dryRun;
    try {
      dryRun = spawnSync('bash', [
        scriptPath,
        '--root',
        fixtureRoot,
        '--origin',
        'https://reader.example.com',
        '--dry-run',
        'a'.repeat(40)
      ], { encoding: 'utf8' });
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /exact revision/);
    assert.match(dryRun.stdout, /rollback:\s+automatic/);
    assert.match(source, /flock -n 9/);
    assert.match(source, /mv -Tf "\$CURRENT_LINK\.next" "\$CURRENT_LINK"/);
    assert.match(source, /http:\/\/127\.0\.0\.1:\$PORT\/ready/);
    assert.match(source, /rollback\(\)/);
    assert.match(source, /write_receipt "rolled-back" true/);
  });

  await check('release directories must link the shared data and cache, never a nested data/data', () => {
    const scriptPath = resolve(__dirname, '..', 'scripts', 'deploy-prod.sh');
    const source = readFileSync(scriptPath, 'utf8');
    assert.match(source, /assert_shared_link "\$RELEASE_DIR\/data" "\$REPO_ROOT\/data" data/);
    assert.match(source, /assert_shared_link "\$RELEASE_DIR\/cache" "\$REPO_ROOT\/cache" cache/);
    assert.ok(source.indexOf('assert_shared_link "$RELEASE_DIR/data"') < source.indexOf('switch_current "$RELEASE_DIR"'),
      'the link is asserted before the live symlink switches');
    // Exercise the function itself against a fixture tree.
    const functionSource = source.slice(source.indexOf('assert_shared_link() {'), source.indexOf('release_format_version() {'));
    const root = mkdtempSync(resolve(tmpdir(), 'xandrio-deploy-link-'));
    try {
      const run = (setup) => spawnSync('bash', ['-c', `set -euo pipefail\n${functionSource}\n${setup}`], { encoding: 'utf8', cwd: root });
      const good = run('mkdir -p shared/data release && ln -s "$PWD/shared/data" release/data && assert_shared_link "$PWD/release/data" "$PWD/shared/data" data');
      assert.equal(good.status, 0, good.stderr);
      const realDir = run('mkdir -p shared2/data release2/data && assert_shared_link "$PWD/release2/data" "$PWD/shared2/data" data');
      assert.notEqual(realDir.status, 0);
      assert.match(realDir.stderr, /must be a symlink/);
      const nested = run('mkdir -p shared3/data release3/data && ln -s "$PWD/shared3/data" release3/data && assert_shared_link "$PWD/release3/data" "$PWD/shared3/data" data');
      assert.notEqual(nested.status, 0, 'ln into an existing directory creates data/data and must be refused');
      const wrong = run('mkdir -p shared4/data other4 release4 && ln -s "$PWD/other4" release4/data && assert_shared_link "$PWD/release4/data" "$PWD/shared4/data" data');
      assert.notEqual(wrong.status, 0);
      assert.match(wrong.stderr, /expected the shared data directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await check('automatic rollback is refused once the new release raised the data format version', () => {
    const scriptPath = resolve(__dirname, '..', 'scripts', 'deploy-prod.sh');
    const source = readFileSync(scriptPath, 'utf8');
    assert.match(source, /write_receipt "rollback-refused" false/);
    assert.match(source, /data\/format-version/);
    const fnStart = source.indexOf('release_format_version() {');
    const fnEnd = source.indexOf('if [ ! -f "$RELEASE_DIR/.xandrio-ready" ]');
    const functions = source.slice(fnStart, fnEnd);
    const root = mkdtempSync(resolve(tmpdir(), 'xandrio-deploy-format-'));
    try {
      // The extracted functions run from a script file, and each case passes
      // its setup as data, so no shell command string is ever built.
      const harness = resolve(root, 'harness.sh');
      writeFileSync(harness, `set -euo pipefail\nREPO_ROOT="$PWD"\n${functions}\neval "$1"\n`);
      const run = (setup, ...args) => spawnSync('bash', [harness, setup, ...args], { encoding: 'utf8', cwd: root });
      const legacy = run('mkdir -p old && release_format_version "$PWD/old"');
      assert.equal(legacy.stdout.trim(), '1', 'a release without the module supports version 1');
      const current = run('release_format_version "$2"', resolve(__dirname, '..'));
      assert.equal(current.stdout.trim(), String(require('../lib/data-format-version').DATA_FORMAT_VERSION));
      assert.equal(run('data_format_version').stdout.trim(), '0', 'no file reads as version 0');
      assert.equal(run('mkdir -p data && printf "3\\n" > data/format-version && data_format_version').stdout.trim(), '3');
      assert.equal(run('mkdir -p data && printf "junk" > data/format-version && data_format_version').stdout.trim(), '0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await check('the Kokoro engine follows the release, restarts only on change, and falls back', () => {
    const source = readFileSync(resolve(__dirname, '..', 'scripts', 'deploy-prod.sh'), 'utf8');
    const functions = source.slice(source.indexOf('ENGINE_SERVICE="xandrio-kokoro"'), source.indexOf('write_receipt() {'));
    assert.ok(source.lastIndexOf('\ndeploy_engine\n') > source.indexOf('external readiness failed'),
      'the engine restarts only after the web release is ready');
    const root = mkdtempSync(resolve(tmpdir(), 'xandrio-deploy-engine-'));
    try {
      const harness = resolve(root, 'harness.sh');
      // Fakes: systemctl logs restarts, and an engine is healthy unless its
      // script says "broken". The state between runs is only what is on disk.
      writeFileSync(harness, `set -euo pipefail
REPO_ROOT="$PWD"; DEPLOYMENTS_DIR="$PWD"; REVISION=new; SUDO=""
RELEASE_DIR="$PWD/$1"; PREVIOUS_TARGET="$PWD/old"; CURRENT_LINK="$PWD/current"
ln -sfn "$RELEASE_DIR" "$CURRENT_LINK"
command -v sha256sum >/dev/null || sha256sum() { shasum -a 256; }
${functions}
SYSTEMD_DIR="$PWD/systemd"
systemctl() {
  case "$1" in cat) [ ! -e no-unit ] ;; restart) echo restart >> restarts ;; *) true ;; esac
}
wait_for_url() {
  ! grep -q broken "$(sed -n 's/^ExecStart=.* //p' "$SYSTEMD_DIR/xandrio-kokoro.service.d/release-directory.conf" | tail -1)"
}
deploy_engine
echo "$ENGINE_RESULT $(cat restarts 2>/dev/null | wc -l | tr -d ' ')"
`);
      const helper = (name, content) => writeFileSync(resolve(root, name, 'm4-server', 'engine_idle.py'), content);
      const engine = (name, content) => {
        mkdirSync(resolve(root, name, 'm4-server'), { recursive: true });
        writeFileSync(resolve(root, name, 'm4-server', 'kokoro-server.py'), content);
      };
      mkdirSync(resolve(root, 'kokoro-venv', 'bin'), { recursive: true });
      writeFileSync(resolve(root, 'kokoro-venv', 'bin', 'python'), '', { mode: 0o755 });
      engine('old', 'one'); engine('same', 'one'); engine('changed', 'two'); engine('bad', 'broken');
      const deploy = release => {
        const result = spawnSync('bash', [harness, release], { encoding: 'utf8', cwd: root });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim().split('\n').at(-1);
      };
      const dropIn = () => readFileSync(resolve(root, 'systemd', 'xandrio-kokoro.service.d', 'release-directory.conf'), 'utf8');
      assert.equal(deploy('old'), 'updated 1');
      assert.match(dropIn(), /^ExecStart=\nExecStart=\S+\/kokoro-venv\/bin\/python \S+\/current\/m4-server\/kokoro-server\.py$/m);
      assert.equal(deploy('same'), 'unchanged 1', 'an identical engine keeps its loaded model');
      assert.equal(deploy('changed'), 'updated 2');
      helper('same', 'idle');
      assert.equal(deploy('same'), 'updated 3', 'a module the engine imports counts as an engine change');
      assert.equal(deploy('changed'), 'updated 4');
      assert.equal(deploy('bad'), 'restored 6');
      assert.match(dropIn(), /\/old\/m4-server\/kokoro-server\.py/);
      assert.equal(deploy('changed'), 'updated 7', 'a restored engine is not mistaken for a deployed one');
      writeFileSync(resolve(root, 'no-unit'), '');
      assert.equal(deploy('bad'), 'absent 7');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await check('production receipt reads the active release without root-owned Git access', () => {
    const source = readFileSync(resolve(
      __dirname,
      '..',
      'scripts',
      'release',
      'deploy-production.mjs'
    ), 'utf8');
    assert.match(source, /`cat \$\{remoteDir\}\/current\/\.xandrio-revision`/);
    assert.match(source, /`cat \$\{remoteDir\}\/deployments\/latest\.json`/);
    assert.match(source, /\$\{publicRevision\}:scripts\/deploy-prod\.sh/);
  });

  // The remote side is a real shell in a folder that stands in for the VPS.
  async function remoteRun(script, { drop = () => false, tamper = null, args = ['one', 'two'], ...options } = {}) {
    const directory = mkdtempSync(resolve(tmpdir(), 'xandrio-remote-deploy-'));
    let calls = 0;
    const output = [];
    const ssh = (command, input = '') => {
      calls += 1;
      const when = drop(calls);
      const lost = () => Object.assign(new Error('Command failed: ssh'), {
        stderr: 'Read from remote host 203.0.113.10: Connection reset by peer\nclient_loop: send disconnect: Broken pipe'
      });
      if (when === 'before') throw lost();
      const sent = when === 'truncated' ? input.slice(0, 10) : input;
      const altered = tamper ? tamper(command) : command;
      if (altered !== command) tamper = null;
      const result = spawnSync('bash', ['-c', altered], { input: sent, encoding: 'utf8' });
      if (when || result.signal) throw lost();
      if (result.status !== 0) {
        throw Object.assign(new Error(`remote exited ${result.status}`), { stderr: result.stderr, status: result.status });
      }
      return result.stdout;
    };
    try {
      let error = null;
      try {
        deployment.runDetachedDeployment({
          ssh, script: script.replaceAll('$HERE', directory), args, remoteDir: directory, id: 'test-run',
          write: text => output.push(text), sleep: () => {}, waitSeconds: 0.2, ...options
        });
      } catch (caught) { error = caught; }
      let effects = '';
      try { effects = readFileSync(resolve(directory, 'effects'), 'utf8'); } catch {}
      return { error, effects, output: output.join(''), calls };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const DEPLOY = 'set -e\necho "start $1 $2"\necho ran >> "$HERE/effects"\nsleep 0.3\necho finished\n';

  await check('a deployment is followed to its end and its output is shown once', async () => {
    const run = await remoteRun(DEPLOY);
    assert.equal(run.error, null);
    assert.equal(run.output, 'start one two\nfinished\n');
    assert.equal(run.effects, 'ran\n');
  });

  await check('a connection lost at any point neither stops nor repeats a deployment', async () => {
    const total = (await remoteRun(DEPLOY)).calls;
    assert.ok(total >= 4, 'upload, start, follow and clean-up');
    for (let at = 1; at <= total; at += 1) {
      for (const when of ['before', 'truncated', 'after']) {
        const run = await remoteRun(DEPLOY, { drop: call => call === at && when });
        assert.equal(run.error, null, `call ${at} lost ${when}: ${run.error?.message}`);
        assert.equal(run.effects, 'ran\n', `call ${at} lost ${when}: the script ran exactly once`);
        assert.equal(run.output, 'start one two\nfinished\n', `call ${at} lost ${when}`);
      }
    }
  });

  await check('a start request that died before starting anything is repeated', async () => {
    const run = await remoteRun(DEPLOY, { tamper: command => (command.includes('nohup')
      ? command.replace(/\[ -e pid \][\s\S]*$/, () => 'kill -9 $$') : command) });
    assert.equal(run.error, null, run.error?.message);
    assert.equal(run.effects, 'ran\n');
  });

  await check('a deployment killed on the server is reported, not waited out', async () => {
    assert.match((await remoteRun('kill -9 $PPID $$\n')).error.message, /stopped on the server without finishing/);
    // Only the wrapper died: the script itself is still at work.
    const run = await remoteRun('kill -9 $PPID\nsleep 1\necho ran >> "$HERE/effects"\n');
    assert.equal(run.effects, 'ran\n', 'a script that is still running is waited for');
    assert.match(run.error.message, /stopped on the server without finishing/);
  });

  await check('only the merge that published the tested source can be deployed, with its checks passed', async () => {
    const { assertRevisionChecked, publishedRevision } = await import(pathToFileURL(resolve(__dirname, '../scripts/release/merge-release.mjs')));
    const repository = mkdtempSync(resolve(tmpdir(), 'xandrio-published-'));
    const git = (...args) => {
      const result = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repository, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    const commit = (file, text, message) => {
      writeFileSync(resolve(repository, file), text);
      git('add', '.');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    try {
      git('init', '-qb', 'main');
      commit('app.js', 'one', 'base');
      git('branch', 'public');
      const source = commit('app.js', 'two', 'private work');
      git('checkout', '-qb', 'sync', 'public');
      commit('app.js', 'two', `work\n\nXandrio-Source-Commit: ${source}`);
      git('checkout', '-q', 'public');
      assert.throws(() => publishedRevision({ git, source, ref: 'public' }), /does not record/);
      git('merge', '-q', '--no-ff', '-m', 'Merge', 'sync');
      const merge = git('rev-parse', 'HEAD');
      assert.equal(publishedRevision({ git, source, ref: 'public' }), merge);
      commit('app.js', 'untested', 'someone else');
      assert.equal(publishedRevision({ git, source, ref: 'public' }), merge, 'a later public commit is not deployed');

      const pullRequests = [{ merge_commit_sha: merge, merged_at: 'now', html_url: 'pr' }];
      const passed = ['verify', 'dependency-review'].map(name => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' }));
      const checked = statusCheckRollup => assertRevisionChecked({
        revision: merge, pullRequests,
        view: () => ({ state: 'MERGED', headRefOid: 'h', mergeCommit: { oid: merge }, statusCheckRollup })
      });
      checked(passed);
      assert.throws(() => checked([passed[0], { ...passed[1], conclusion: 'SKIPPED' }]), /dependency-review: SKIPPED/);
      assert.throws(() => checked([passed[0]]), /have not finished/);
      assert.throws(() => assertRevisionChecked({ revision: 'x', pullRequests, view() {} }), /no merged pull request/);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  await check('a deployment that fails on the server fails the release, with its output', async () => {
    const run = await remoteRun('echo "error: readiness failed" >&2\nexit 7\n');
    assert.match(run.error.message, /exit code 7/);
    assert.match(run.output, /error: readiness failed/);
  });

  await check('a refused login is reported at once, and a silent server within the time limit', async () => {
    let attempts = 0;
    assert.throws(() => deployment.runDetachedDeployment({
      ssh: () => { attempts += 1; throw Object.assign(new Error('ssh'), { stderr: 'Permission denied (publickey).' }); },
      script: 'true', args: [], remoteDir: '/nonexistent', id: 'x', sleep: () => {}
    }), /ssh/);
    assert.equal(attempts, 1);
    const run = await remoteRun('sleep 3\n', { timeoutMs: 500 });
    assert.match(run.error.message, /still running/);
  });

  await check('public workflows install Chromium before browser-backed unit suites', () => {
    for (const workflow of ['test.yml', 'docker-image.yml']) {
      const source = readFileSync(resolve(__dirname, '..', '.github', 'workflows', workflow), 'utf8');
      const installBrowser = source.indexOf('playwright install --with-deps chromium');
      const runTests = source.indexOf('npm test');
      assert.notEqual(installBrowser, -1, `${workflow} must install Chromium`);
      assert.notEqual(runTests, -1, `${workflow} must run the repository suite`);
      assert.ok(installBrowser < runTests, `${workflow} must install Chromium before npm test`);
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
