// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Content a module adds to the start of a call (ports `StartPanel`), against the real server:
 *
 *   - without a module, /capabilities says null and the page carries two empty, hidden places;
 *   - with one, it names the script, and the script is served;
 *   - a second module's is ignored, with a warning;
 *   - a script anywhere but on this instance is refused, and so is what is not a script;
 *   - switched off with EUDI_FEATURES_OFF it is gone from /capabilities.
 *
 * That the page fills the places, and what it does when the script fails, needs a browser and is
 * not part of this test.
 *
 * Usage: npm run test:start-panel
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-start-panel-'));
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };

function module(id, script) {
  const dir = join(work, id);
  mkdirSync(join(dir, 'client'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: id, version: '0.0.1', main: 'index.js',
    whosit: { id, coreApi: '^1', features: [{ id, title: 'Demo' }] },
  }));
  writeFileSync(join(dir, 'client', 'panel.js'), 'export function mount() {}\n');
  writeFileSync(join(dir, 'index.js'), `
module.exports.register = () => ({ clientAssetsDir: ${JSON.stringify(join(dir, 'client'))}, startPanel: { script: ${JSON.stringify(script)} } });
`);
  return dir;
}
const one = module('demo-one', '/modules/demo-one/panel.js');
const two = module('demo-two', '/modules/demo-two/panel.js');
const bad = [
  module('demo-away', 'https://example.org/panel.js'),
  module('demo-slashes', '//example.org/panel.js'),
  module('demo-up', '/modules/../panel.js'),
  module('demo-page', '/modules/demo-page/panel.html'),
];

const procs = [];
async function start(port, env) {
  const log = [];
  const p = spawn('npx', ['tsx', 'src/server.ts'], {
    cwd: root, detached: true,
    env: { ...process.env, PORT: String(port), EUDI_VERIFIER: 'none', NODE_ENV: 'development', EUDI_DATA_DIR: join(work, `data-${port}`),
      EUDI_MODULES: '', EUDI_FEATURES_OFF: '', EUDI_BRAND_LOGO: '', EUDI_BRAND_NAME: '', EUDI_OPERATOR_PAGES: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (d) => log.push(String(d))); p.stderr.on('data', (d) => log.push(String(d)));
  procs.push(p);
  const base = `http://127.0.0.1:${port}`;
  for (let t0 = Date.now(); Date.now() - t0 < 25000; ) {
    try { if ((await fetch(`${base}/health`)).ok) return { base, log: () => log.join('') }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${base} did not start: ${log.join('')}`);
}
const caps = async (s) => (await (await fetch(`${s.base}/capabilities`)).json()).startPanel;

try {
  const [none, both, off, refused] = await Promise.all([
    start(4181, {}),
    start(4182, { EUDI_MODULES: `${one},${two}` }),
    start(4183, { EUDI_MODULES: one, EUDI_FEATURES_OFF: 'demo-one' }),
    start(4184, { EUDI_MODULES: bad.join(',') }),
  ]);
  check('no module: null', (await caps(none)) === null, JSON.stringify(await caps(none)));
  const html = await (await fetch(`${none.base}/?new=1`)).text();
  for (const id of ['start-panel', 'start-row']) {
    check(`the page has #${id}, empty and hidden`, new RegExp(`<div id="${id}"[^>]* hidden></div>`).test(html));
  }
  check('a module: its script', JSON.stringify(await caps(both)) === '{"script":"/modules/demo-one/panel.js"}', JSON.stringify(await caps(both)));
  const js = await fetch(both.base + '/modules/demo-one/panel.js');
  check('the script is served as one', js.ok && /javascript/.test(js.headers.get('content-type') || ''), `${js.status} ${js.headers.get('content-type')}`);
  check('the second module\'s is ignored, with a warning', /"demo-two": startPanel ignored/.test(both.log()));
  check('switched off: null', (await caps(off)) === null, JSON.stringify(await caps(off)));
  check('elsewhere, or not a script: refused', (await caps(refused)) === null, JSON.stringify(await caps(refused)));
  for (const id of ['demo-away', 'demo-slashes', 'demo-up', 'demo-page']) {
    check(`${id}: a warning says so`, refused.log().includes(`"${id}": startPanel ignored`));
  }
} catch (e) {
  check('ran', false, e.message);
} finally {
  for (const p of procs) { try { process.kill(-p.pid); } catch {} }
  rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : '\nAll start panel checks passed.');
process.exit(failures ? 1 : 0);
