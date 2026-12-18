/** Retired Anna clients can inspect and remove a key but cannot replace it. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const { registerPreferencesRoutes } = require('../lib/routes/preferences-routes');

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-retired-'));
  const file = path.join(root, 'annas-auth.json');
  await fs.writeFile(file, JSON.stringify({ secretKey: 'existing-fixture' }));
  const app = express();
  app.use(express.json());
  registerPreferencesRoutes(app, {
    requireAdmin: (_req, _res, next) => next(),
    annasAuthFile: file,
    getAnnasConfig: () => ({ secretKey: 'existing-fixture', keySource: 'settings' })
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/annas`;
  try {
    const status = await (await fetch(base + '/status')).json();
    assert.equal(status.deprecated, true);
    assert.equal(status.configured, false);
    assert.equal(status.hasKey, true);
    assert.equal(status.keySource, 'settings');
    assert(!JSON.stringify(status).includes('existing-fixture'));
    const replace = await fetch(base + '/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secretKey: 'new-fixture', baseUrl: 'https://unsafe.test' })
    });
    assert.equal(replace.status, 410);
    assert(!(await replace.text()).includes('new-fixture'));
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).secretKey, 'existing-fixture');
    for (let i = 0; i < 2; i++) {
      const removed = await fetch(base + '/configure', { method: 'DELETE' });
      assert.equal(removed.status, 200);
      assert.equal((await removed.json()).configured, false);
      await assert.rejects(fs.access(file), { code: 'ENOENT' });
    }
    console.log('Deprecated source rejects writes and permits local cleanup — 1 passed');
  } finally {
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
