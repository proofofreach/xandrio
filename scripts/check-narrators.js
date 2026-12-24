#!/usr/bin/env node
/**
 * Makes the Kokoro engine speak one short line per language and records the
 * result in data/narrator-check.json; the running server picks it up within
 * 15 seconds. The last line of output is "ok", "unknown" or "hidden: …".
 * The engine never decides a deployment, so this always exits 0.
 *
 * Run by scripts/deploy-prod.sh, or by hand after repairing an engine:
 *   node scripts/check-narrators.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { LANGUAGES, checkNarrators } = require('../lib/narrator-check');

const stateFile = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'narrator-check.json');
const engineUrl = (process.env.KOKORO_TTS_URL || 'http://127.0.0.1:8766').replace(/\/+$/, '');

function previousLanguages() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8')).languages || {};
  } catch {
    return {};
  }
}

(async () => {
  const results = await checkNarrators({ engineUrl });
  const languages = previousLanguages();
  for (const [code, { speaks, reason }] of Object.entries(results)) {
    if (reason) console.error(`${LANGUAGES[code].name}: ${reason}`);
    if (speaks !== null) languages[code] = speaks;
  }
  const temporary = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ checkedAt: new Date().toISOString(), languages })}\n`, { mode: 0o644 });
  fs.renameSync(temporary, stateFile);

  const hidden = Object.keys(LANGUAGES).filter(code => languages[code] === false).map(code => LANGUAGES[code].name);
  const unknown = Object.keys(LANGUAGES).some(code => results[code]?.speaks == null);
  console.log(unknown ? 'unknown' : hidden.length ? `hidden: ${hidden.join(', ')}` : 'ok');
})().catch(error => {
  console.error(`The narrator check could not run: ${error.message}`);
  console.log('unknown');
});
