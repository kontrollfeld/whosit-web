// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Actions in a call (src/call-actions.ts, ports `ModuleAction` / `CallPort`) — with a throwaway
 * module, a verifier stand-in and two participants over the real signalling.
 *
 * What must hold:
 *   - Only a verified host can list and start actions, and only for a verified, confirmed guest.
 *   - The guest is told which verified data the module will receive — what the choice needs AND
 *     the guest presented in this call, nothing else — before anything is handed over.
 *   - The module gets that identity once, only after the guest agreed, only with the token, only
 *     while the guest is still in the call; "done" reaches the host once.
 *   - Declining, withdrawing and leaving end an action and tell the other side.
 *   - A module's line above the picture (`ActionStatus`): only after the exchange, only for that
 *     host and guest, the link only for the guest, plain text, and gone for good when one leaves.
 *   - The panel may open a new window, but may not replace the page the call runs in.
 *
 * Usage: npm run test:call-actions
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { verifierResults, sessionForWebhook } from './lib/verifier-results.mjs';

const VERIFIER_PORT = 3997;
const APP_PORT = 3998;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-call-actions-'));
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };

// ── The module ───────────────────────────────────────────────────────────────────────────────
const modDir = join(work, 'demo-aktion');
mkdirSync(modDir);
writeFileSync(join(modDir, 'package.json'), JSON.stringify({
  name: 'demo-aktion', version: '0.0.1', main: 'index.js',
  whosit: { id: 'demo-aktion', coreApi: '^1', features: [{ id: 'demo-aktion', title: 'Demo' }], clientAliases: ['demo'] },
}));
writeFileSync(join(modDir, 'index.js'), `
const raeume = new Set();
const zeilen = new Map();
module.exports.register = () => ({
  // The call's lifecycle, as a module sees it: to check that redeem names the same room.
  plugins: [{ name: 'demo-aktion', onReady: (c) => { raeume.add(c.roomId); } }],
  actions: [{
    id: 'senden', label: 'Formular senden',
    choices: () => [{ id: 'f1', label: 'Selbstauskunft', attrs: ['given_name', 'birth_date'] }, { id: 'f2', label: 'Ohne Ausweis', attrs: [] }],
    path: (id) => '/demo/f/' + id,
  }],
  routes(r, ctx) {
    r.get('/einloesen', (req, res) => { const id = ctx.calls.redeem(String(req.query.ruf || '')); res.json({ id, gleicherRaum: !!id && raeume.has(id.room) }); });
    r.get('/fertig', (req, res) => res.json({ ok: ctx.calls.done(String(req.query.ruf || ''), { summary: 'Eingang 42' }) }));
    r.get('/zeile', (req, res) => {
      const { ruf, ...line } = req.query;
      if (!zeilen.get(ruf)) zeilen.set(ruf, ctx.calls.status(String(ruf || '')));
      const z = zeilen.get(ruf);
      if (!z) return res.json({ handle: false });
      if (line.weg) { z.clear(); return res.json({ handle: true }); }
      res.json({ handle: true, set: z.set({ ...line, active: line.active === 'ja' }) });
    });
    r.get('/rahmen', (req, res) => res.json({ frameOrigins: ctx.frameOrigins }));
  },
});
`);

// ── Verifier stand-in ────────────────────────────────────────────────────────────────────────
const offers = new Map();
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const verifier = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (req.method === 'POST' && p === '/api/oauth2/token') return json(res, 200, { access_token: 't' });
  if (req.method === 'POST' && p === '/api/verifier/config') { await readBody(req); return json(res, 200, {}); }
  if (req.method === 'POST' && p === '/api/verifier/offer') {
    const b = JSON.parse(await readBody(req));
    const id = randomUUID();
    offers.set(id, b.webhook.url);
    return json(res, 200, { uri: `http://x/${id}`, crossDeviceUri: `http://x/${id}`, session: id });
  }
  if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && p.startsWith('/api/session/')) return json(res, 200, results.lookup(p.split('/').pop()));
  return json(res, 404, {});
});
const results = verifierResults();
/** A wallet's answer as the verifier delivers it: recorded there first (the app reads it back
 *  from there, see scripts/lib/verifier-results.mjs), then the callback. */
const deliver = (url, body) => {
  results.record(sessionForWebhook(offers, url), body);
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};
const present = (auth, values) => deliver(offers.get(String(auth.uri).split('/').pop()), { status: 'completed', credentials: [{ values: [values] }] });

function participant(roomId) {
  const seen = [];
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}`);
  const p = {
    ws, seen,
    send: (o) => ws.send(JSON.stringify(o)),
    last: (type, pred = () => true) => [...seen].reverse().find((m) => m.type === type && pred(m)),
    async wait(type, pred = () => true, ms = 8000) {
      const hit = p.last(type, pred);
      if (hit) return hit;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timed out waiting for: ${type}`)), ms);
        const on = (raw) => {
          let m; try { m = JSON.parse(raw.toString()); } catch { return; }
          if (m.type === type && pred(m)) { clearTimeout(t); ws.off('message', on); resolve(m); }
        };
        ws.on('message', on);
      });
    },
    /** Nothing of this type arrives within `ms`. */
    async none(type, ms = 600) { const n = seen.filter((m) => m.type === type).length; await new Promise((r) => setTimeout(r, ms)); return seen.filter((m) => m.type === type).length === n; },
  };
  ws.on('message', (raw) => { try { seen.push(JSON.parse(raw.toString())); } catch {} });
  ws.on('open', () => p.send({ type: 'join', roomId, clientId: randomUUID(), wantAuth: true }));
  return p;
}

const log = [];
const app = spawn('npx', ['tsx', 'src/server.ts'], {
  cwd: root, detached: true,
  env: {
    ...process.env, PORT: String(APP_PORT), PUBLIC_URL: `http://127.0.0.1:${APP_PORT}`,
    EUDI_EDITION: 'community', EUDI_PRO_MODULE: '', EUDI_MODULES: modDir, EUDI_FEATURES_OFF: '', EUDI_PROMO_ALL_PRO: '',
    EUDI_DATA_DIR: work, EUDIPLO_BASE_URL: `http://127.0.0.1:${VERIFIER_PORT}`, EUDIPLO_CLIENT_ID: 't', EUDIPLO_CLIENT_SECRET: 'ts',
    EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: '', EUDI_MAX_PARTICIPANTS: '3',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
app.stdout.on('data', (d) => log.push(d.toString()));
app.stderr.on('data', (d) => log.push(d.toString()));
const A = `http://127.0.0.1:${APP_PORT}`;
const get = async (p) => (await fetch(`${A}${p}`)).json();
const clients = [];

async function call({ group = false } = {}) {
  const roomId = randomUUID();
  const host = participant(roomId); clients.push(host);
  await host.wait('status');
  // set-config replaces the offer from the join; present to the new one, not to the one
  // already in `seen` (the app reads the verifier config back before saving it, so the new
  // offer can come a moment later).
  const joined = await host.wait('auth');
  host.send({ type: 'set-config', mode: 'chat', requestedAttrs: ['given_name', 'family_name'], disclosedAttrs: ['given_name', 'family_name'], ...(group ? { openRoom: true } : {}) });
  await present(await host.wait('auth', (m) => m.uri !== joined.uri), { given_name: 'Hanna', family_name: 'Host' });
  await host.wait('status', (m) => m.self.verified);
  const guest = participant(roomId); clients.push(guest);
  await present(await guest.wait('auth'), { given_name: 'Gustav', family_name: 'Gast' });
  await guest.wait('status', (m) => m.self.verified);
  host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
  await host.wait('status', (m) => m.revealed === true);
  const guestPeer = host.last('status').peers[0].peerId;
  return { host, guest, guestPeer, roomId };
}

try {
  await new Promise((r) => verifier.listen(VERIFIER_PORT, r));
  for (let t = Date.now(); ; ) {
    try { if ((await fetch(`${A}/health`)).ok) break; } catch {}
    if (Date.now() - t > 30000) throw new Error(log.join(''));
    await new Promise((r) => setTimeout(r, 250));
  }
  check('/capabilities says actions are offered', (await get('/capabilities')).actions === true);
  check('the module learns the app origins that may frame its page', (await get('/demo/rahmen')).frameOrigins.includes('https://localhost'));

  const { host, guest, guestPeer } = await call();

  console.log('\nOnly the host lists and starts');
  guest.send({ type: 'actions-list' });
  check('a guest gets no list', await guest.none('actions'));
  host.send({ type: 'actions-list' });
  const list = await host.wait('actions');
  check('the host gets the actions with their choices', list.items.length === 1 && list.items[0].label === 'Formular senden' && list.items[0].choices.length === 2, JSON.stringify(list));
  check('without attribute lists — the host does not need them', !('attrs' in list.items[0].choices[0]));

  console.log('\nThe guest is asked, with exactly the data that would go to the module');
  host.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f1' });
  const req = await guest.wait('action-requested');
  check('who, what, which form', req.fromName && req.label === 'Formular senden' && req.title === 'Selbstauskunft', JSON.stringify(req));
  check('only what the form needs AND was presented: the first name — no birth date (not presented)', JSON.stringify(req.attrs) === '["given_name"]', JSON.stringify(req.attrs));
  check('the host sees it is pending', (await host.wait('action-pending')).title === 'Selbstauskunft');
  check('the guest gets no address before agreeing', !guest.last('action-open'));
  guest.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f1' });
  check('a guest cannot start one', await host.none('action-requested') && guest.seen.filter((m) => m.type === 'action-requested').length === 1);

  guest.send({ type: 'action-accept', runId: req.runId });
  const offen = await guest.wait('action-open');
  check('agreed: the panel address with a token', /^\/demo\/f\/f1\?ruf=[\w-]{40,}$/.test(offen.path), offen.path);
  check('the host is told', (await host.wait('action-accepted')).title === 'Selbstauskunft');
  const ruf = new URLSearchParams(offen.path.split('?')[1]).get('ruf');

  console.log('\nThe module gets the identity once');
  const zeile = (ruf, o = {}) => get(`/demo/zeile?${new URLSearchParams({ ruf, ...o })}`);
  check('no line before the exchange', (await zeile(ruf, { label: 'x' })).handle === false);
  check('a made-up token: nothing', (await get('/demo/einloesen?ruf=falsch')).id === null);
  const eingeloest = await get(`/demo/einloesen?ruf=${ruf}`);
  const id = eingeloest.id;
  check('the first name from the call — and nothing else', id && JSON.stringify(id.claims) === '{"given_name":"Gustav"}' && id.action === 'senden' && id.choice === 'f1', JSON.stringify(id));
  check('…and the call\'s room, the same one the module\'s onReady hook saw', typeof id?.room === 'string' && eingeloest.gleicherRaum === true, JSON.stringify(eingeloest));
  check('only once', (await get(`/demo/einloesen?ruf=${ruf}`)).id === null);

  console.log('\nThe module\'s line above the picture');
  const items = (p) => p.last('action-statuses')?.items ?? [];
  const lineOf = (p, text) => p.wait('action-statuses', (m) => m.items.some((i) => i.text === text)).then((m) => m.items.find((i) => i.text === text));
  check('empty when the call connects', (await host.wait('action-statuses')).items.length === 0);
  check('set', (await zeile(ruf, { label: 'Formular', text: 'Seite 1', active: 'ja', guestPath: '/demo/k/1?s=geheim' })).set === true);
  const beimHost = await lineOf(host, 'Seite 1'); const beimGast = await lineOf(guest, 'Seite 1');
  check('the host sees it, without the guest\'s link', beimHost.label === 'Formular' && beimHost.active === true && beimHost.with === guestPeer && !('path' in beimHost), JSON.stringify(beimHost));
  check('the guest sees it with the link', beimGast.path === '/demo/k/1?s=geheim', JSON.stringify(beimGast));
  const vorher = guest.seen.filter((m) => m.type === 'action-statuses').length;
  await zeile(ruf, { label: 'Formular', text: 'Seite 1', active: 'ja', guestPath: '/demo/k/1?s=geheim' });
  check('the same line again sends nothing', await guest.none('action-statuses') && guest.seen.filter((m) => m.type === 'action-statuses').length === vorher);
  for (const [name, guestPath] of [['another host', '//boese.example/x'], ['a scheme', 'javascript:alert(1)'], ['a backslash', '/\\boese.example'], ['an address behind the slash', '/https://boese.example/x'], ['a scheme behind the slash', '/javascript:alert(1)']]) {
    await zeile(ruf, { label: 'Formular', text: name, guestPath });
    check(`a link to ${name} is left out`, !('path' in await lineOf(guest, name)));
  }
  check('nothing to show: refused, the line stays', (await zeile(ruf, { label: ' ', text: '\n' })).set === false && items(host).length === 1);
  await zeile(ruf, { label: 'L'.repeat(200), text: 'a\u0000b\u202ec\nd' });
  const kurz = await lineOf(host, 'a b c d');
  check('one line of plain text, limited in length', kurz.label.length === 40, JSON.stringify(kurz));
  await zeile(ruf, { weg: '1' });
  check('cleared for both', await host.none('action-statuses') && items(host).length === 0 && items(guest).length === 0);

  console.log('\nDone');
  check('done', (await get(`/demo/fertig?ruf=${ruf}`)).ok === true);
  const fertig = await host.wait('action-done');
  check('the host sees it, with the module\'s summary', fertig.title === 'Selbstauskunft' && fertig.summary === 'Eingang 42', JSON.stringify(fertig));
  check('the guest\'s panel is told to close', !!(await guest.wait('action-done')));
  check('the line can still be written after "done"', (await zeile(ruf, { label: 'Formular', text: 'danach' })).set === true && !!(await lineOf(guest, 'danach')));
  check('done only once', (await get(`/demo/fertig?ruf=${ruf}`)).ok === false);

  console.log('\nDeclined, withdrawn');
  host.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f2' });
  const r2 = await guest.wait('action-requested', (m) => m.runId !== req.runId);
  check('a choice that takes nothing says so', r2.attrs.length === 0);
  guest.send({ type: 'action-decline', runId: r2.runId });
  check('declined: the host is told', (await host.wait('action-declined')).title === 'Ohne Ausweis');
  host.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f1' });
  const r3 = await host.wait('action-pending', (m) => m.runId !== req.runId && m.runId !== r2.runId);
  host.send({ type: 'action-cancel', runId: r3.runId });
  check('withdrawn: the guest is told', !!(await guest.wait('action-cancelled', (m) => m.runId === r3.runId)));
  host.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'nichtda' });
  check('an unknown choice: refused', !!(await host.wait('action-error')));

  console.log('\nThe guest leaves while the panel is open');
  host.send({ type: 'action-start', to: guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f1' });
  const r4 = await guest.wait('action-requested', (m) => ![req.runId, r2.runId, r3.runId].includes(m.runId));
  guest.send({ type: 'action-accept', runId: r4.runId });
  const o4 = await guest.wait('action-open', (m) => m.runId === r4.runId);
  const ruf4 = new URLSearchParams(o4.path.split('?')[1]).get('ruf');
  guest.send({ type: 'hangup' });
  check('the host is told it was not completed', !!(await host.wait('action-aborted', (m) => m.runId === r4.runId)));
  check('the line is gone for the host', !!(await host.wait('action-statuses', (m) => m.items.length === 0)) && items(host).length === 0, JSON.stringify(items(host)));
  check('and the module cannot bring it back', (await zeile(ruf, { label: 'Formular', text: 'zu spät' })).set === false && await host.none('action-statuses'));
  check('and the module gets nothing any more', (await get(`/demo/einloesen?ruf=${ruf4}`)).id === null);

  console.log('\nA newcomer takes the place of a guest whose connection is gone');
  const g = await call({ group: true });
  const second = participant(g.roomId); clients.push(second);
  await second.wait('status', (m) => m.peers.length === 2);
  g.host.send({ type: 'action-start', to: g.guestPeer, module: 'demo-aktion', action: 'senden', choice: 'f1' });
  g.guest.send({ type: 'action-accept', runId: (await g.guest.wait('action-requested')).runId });
  const ruf5 = new URLSearchParams((await g.guest.wait('action-open')).path.split('?')[1]).get('ruf');
  await get(`/demo/einloesen?ruf=${ruf5}`);
  await zeile(ruf5, { label: 'Formular', text: 'Gruppe' });
  await lineOf(g.host, 'Gruppe');
  check('a third person in the call does not see the line', !second.seen.some((m) => m.type === 'action-statuses' && m.items.length));
  g.guest.ws.terminate();
  await new Promise((r) => setTimeout(r, 300));
  check('the connection alone gone: the line stays', items(g.host).length === 1);
  const third = participant(g.roomId); clients.push(third);
  await third.wait('status');
  check('their place taken: the line is gone for the host', await g.host.none('action-statuses') && items(g.host).length === 0, JSON.stringify(items(g.host)));
  check('…the open action has ended', !!g.host.last('action-aborted'));
  check('…the module cannot bring it back', (await zeile(ruf5, { label: 'Formular', text: 'zu spät' })).set === false);
  check('…and the newcomer sees nothing of it', !third.seen.some((m) => m.type === 'action-statuses' && m.items.length));

  console.log('\nWhat the panel may do');
  // Read from the markup: without the permission the browser drops the click without a word.
  const panel = readFileSync(join(root, 'public', 'index.html'), 'utf8').match(/<iframe id="aktion-frame"[^>]*sandbox="([^"]*)"/)?.[1].split(' ') ?? [];
  check('a link may open a new window, free of the panel\'s limits', panel.includes('allow-popups') && panel.includes('allow-popups-to-escape-sandbox'), panel.join(' '));
  check('it may not replace the page of the call', panel.length > 0 && !panel.some((x) => x.startsWith('allow-top-navigation')), panel.join(' '));

  console.log('\nThe log');
  check('no name in the log', !/Gustav|Hanna/.test(log.join('')), log.join('').match(/.*(Gustav|Hanna).*/)?.[0]);
} catch (e) {
  failures++;
  console.log(`  ✗ aborted — ${e.stack || e}`);
  console.log(log.join('').slice(-3000));
} finally {
  for (const c of clients) { try { c.ws.close(); } catch {} }
  try { process.kill(-app.pid); } catch {}
  verifier.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
