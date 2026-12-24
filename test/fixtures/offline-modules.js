/**
 * Loads the real offline-download modules in Node.
 *
 * public/js is copied to a temporary folder in which only the edges are
 * replaced: the server API, storage, dialogs and formatting. The modules
 * import each other as they do in a browser, so moving code between them
 * needs no change here.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SOURCE = path.join(__dirname, '..', '..', 'public', 'js');

const STUBS = {
  'api.js': `
    export const API_BASE = window.location.origin;
    export const apiSend = (...args) => globalThis.__offlineApiSend(...args);
    export const canClaimLegacyOfflineStorage = () => globalThis.__canClaimLegacy !== false;
    export const getOfflineStorageScopeId = () => globalThis.__offlineScope || 'default';
    export const serverNow = () => Date.now() - (globalThis.__serverClockOffsetMs || 0);
    export const withRequestDeadline = ({ signal } = {}, request) => request(signal);
    export const syncHeaders = () => ({});`,
  'util/format.js': `
    export const escapeHTML = value => String(value);
    export const relativeTime = () => '';
    export const formatDuration = () => '';`,
  'util/storage.js': `
    export const readJSON = (key, fallback = null) => {
      try { const value = localStorage.getItem(key); return value == null ? fallback : JSON.parse(value); } catch { return fallback; }
    };
    export const writeJSON = (key, value) => {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
    };`,
  'ui/toast.js': `
    export const showToast = (...args) => globalThis.__offlineToasts.push(args);
    export const showUndoToast = () => {};`,
  'ui/confirm.js': `
    export const confirmSheet = (...args) => globalThis.__offlineConfirmSheet(...args);`,
  // Tests that need block storage supply the coordinator themselves.
  'features/offline-device.mjs': `
    export const createOfflineDeviceCoordinator = options => globalThis.__offlineDeviceCoordinator(options);`
};

/** The offline modules' joined source, for tests that read it. */
function offlineSource() {
  const folder = path.join(SOURCE, 'features');
  return fs.readdirSync(folder)
    .filter(name => /^(offline.*|pending-positions)\.m?js$/.test(name) && !/^offline-(device|transfer)\.mjs$/.test(name))
    .map(name => fs.readFileSync(path.join(folder, name), 'utf8'))
    .join('\n');
}

/** import(name): load one module by its path below public/js. */
function installOfflineModules() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xandrio-offline-modules-'));
  fs.cpSync(SOURCE, root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  for (const [name, source] of Object.entries(STUBS)) fs.writeFileSync(path.join(root, name), source);

  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  return { root, load: name => import(pathToFileURL(path.join(root, name)).href) };
}

module.exports = { installOfflineModules, offlineSource };
