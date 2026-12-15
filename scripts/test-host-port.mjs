// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The host port for modules (ports `HostPort`, `HostSignInLink`): a module that offers another way
 * to sign in as host — a passkey, say — can tell who a signed-in tab is and admit a person who is
 * on the host list now, and nobody else; its link appears in /capabilities only with a host list.
 * The tab's token it gets is the core's own: a join with it is admitted like after a wallet sign-in.
 *
 * Usage: npm run test:host-port
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const APP_PORT = 3985;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-host-port-'));
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };

// A stand-in module: a sign-in link, and two routes that use the port.
const modDir = join(work, 'demo-anmeldung');
mkdirSync(modDir);
writeFileSync(join(modDir, 'package.json'), JSON.stringify({
  name: 'demo-anmeldung', version: '0.0.1', main: 'index.js',
  whosit: { id: 'demo-anmeldung', coreApi: '^1', features: [{ id: 'demo-anmeldung', title: 'Demo' }], clientAliases: ['demo'] },
}));
writeFileSync(join(modDir, 'index.js'), `
module.exports.register = () => ({
  hostSignIn: { label: 'Mit Passkey anmelden', path: '/demo/anmelden', manageLabel: 'Passkey verwalten',
    hint: 'Nur zum Anmelden.', offer: { text: 'Nächstes Mal ohne QR-Code?', label: 'Passkey anlegen' }, deviceMark: 'whosit-demo' },
  routes(r, ctx) {
    r.get('/aktiv', (req, res) => res.json({ aktiv: ctx.hosts.active() }));
    r.get('/wer', (req, res) => res.json({ wer: ctx.hosts.whoIs(req.query.t) }));
    r.get('/schluessel', (req, res) => res.json({ key: ctx.clientKey(req) }));
    r.get('/zulassen', (req, res) => res.json({ token: ctx.hosts.admit(String(req.query.f || ''), String(req.query.g || ''), 'demo') }));
  },
});
`);
// A second module that offers no sign-in: it may not admit anyone.
const otherDir = join(work, 'demo-anderes');
mkdirSync(otherDir);
writeFileSync(join(otherDir, 'package.json'), JSON.stringify({
  name: 'demo-anderes', version: '0.0.1', main: 'index.js',
  whosit: { id: 'demo-anderes', coreApi: '^1', features: [{ id: 'demo-anderes', title: 'Demo' }], clientAliases: ['anderes'] },
}));
writeFileSync(join(otherDir, 'index.js'), `
module.exports.register = () => ({
  routes(r, ctx) { r.get('/zulassen', (req, res) => res.json({ token: ctx.hosts.admit('Mustermann', 'Erika', 'x') })); },
});
`);
const hostFile = join(work, 'hosts.json');
writeFileSync(hostFile, JSON.stringify({ hosts: [{ familyName: 'Mustermann', givenName: 'Erika' }] }));

const log = [];
const app = spawn('npx', ['tsx', 'src/server.ts'], {
  cwd: root, detached: true,
  env: {
    ...process.env, PORT: String(APP_PORT), PUBLIC_URL: `http://127.0.0.1:${APP_PORT}`,
    EUDI_EDITION: 'community', EUDI_PRO_MODULE: '', EUDI_MODULES: `${modDir},${otherDir}`, EUDI_FEATURES_OFF: '', EUDI_PROMO_ALL_PRO: '',
    EUDI_DATA_DIR: work, EUDIPLO_BASE_URL: 'http://127.0.0.1:9', EUDIPLO_CLIENT_ID: 't', EUDIPLO_CLIENT_SECRET: 'ts',
    EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: '', EUDI_HOST_FILE: hostFile, EUDI_HOST_ALLOWLIST: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
app.stdout.on('data', (d) => log.push(d.toString()));
app.stderr.on('data', (d) => log.push(d.toString()));
const A = `http://127.0.0.1:${APP_PORT}`;
const get = async (p) => (await fetch(`${A}${p}`)).json();

/** Join a fresh room as its host with this token; the first status says whether it admitted. */
function joinWith(hostSession) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}`);
    const t = setTimeout(() => { ws.close(); resolve(null); }, 8000);
    ws.on('message', (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; } if (m.type === 'status') { clearTimeout(t); ws.close(); resolve(m.self); } });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', roomId: randomUUID(), clientId: randomUUID(), wantAuth: true, hostSession })));
  });
}

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${A}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }

  console.log('\nThe sign-in link');
  const caps = await get('/capabilities');
  check('with a host list, /capabilities names the module\'s link', JSON.stringify(caps.hostSignIn) === JSON.stringify([{ label: 'Mit Passkey anmelden', path: '/demo/anmelden', manageLabel: 'Passkey verwalten', hint: 'Nur zum Anmelden.', offer: { text: 'Nächstes Mal ohne QR-Code?', label: 'Passkey anlegen' }, deviceMark: 'whosit-demo' }]), JSON.stringify(caps.hostSignIn));
  check('the port says a host list is active', (await get('/demo/aktiv')).aktiv === true);

  console.log('\nAdmitting');
  const tok = (await get('/demo/zulassen?f=Mustermann&g=Erika')).token;
  check('a person on the list: a token', typeof tok === 'string' && tok.includes('.'), String(tok));
  check('names written differently are the same person', typeof (await get('/demo/zulassen?f=MUSTERMANN&g=%20erika')).token === 'string');
  check('a person not on the list: nothing', (await get('/demo/zulassen?f=Fremd&g=Mallory')).token === null);
  check('no names: nothing', (await get('/demo/zulassen')).token === null);
  check('a module that offers no sign-in cannot admit anyone', (await get('/anderes/zulassen')).token === null);
  check('the admission is in the audit trail', log.join('').includes('"event":"host-admitted"'), log.join('').slice(-400));
  const wer = (await get(`/demo/wer?t=${encodeURIComponent(tok)}`)).wer;
  check('whoIs: the list entry the token admits, normalised', wer?.familyName === 'mustermann' && wer?.givenName === 'erika', JSON.stringify(wer));
  check('…and how and when: by this module, just now', wer?.via === 'module:demo-anmeldung' && Math.abs(Date.now() - wer?.signedInAt) < 60_000, JSON.stringify(wer));
  check('the client key for a module\'s own rate limits', typeof (await get('/demo/schluessel')).key === 'string');
  check('whoIs: a forged token is nobody', (await get(`/demo/wer?t=${encodeURIComponent(tok.slice(0, -2) + 'xx')}`)).wer === null);
  check('whoIs: no token is nobody', (await get('/demo/wer')).wer === null);

  console.log('\nThe token is the core\'s own');
  const self = await joinWith(tok);
  check('a join with it is admitted, as after a wallet sign-in', self?.admitted === true, JSON.stringify(self));
  check('without one, a host must sign in', (await joinWith(undefined))?.admitted === false);

  console.log('\nTaken off the list');
  writeFileSync(hostFile, JSON.stringify({ hosts: [{ familyName: 'Schmidt', givenName: 'Hans' }] }));
  await new Promise((r) => setTimeout(r, 1200));
  check('the module\'s token stops working at once', (await joinWith(tok))?.admitted === false);
  check('whoIs: nobody', (await get(`/demo/wer?t=${encodeURIComponent(tok)}`)).wer === null);
  check('and the person can no longer be admitted', (await get('/demo/zulassen?f=Mustermann&g=Erika')).token === null);
} catch (e) {
  failures++;
  console.error(e);
  console.error(log.join('').slice(-3000));
} finally {
  try { process.kill(-app.pid); } catch { /* gone */ }
  rmSync(work, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
