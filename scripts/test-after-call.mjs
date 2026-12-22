// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page after a call (src/after-call.ts, ports `AfterCallPage` / `AfterCallPort`) — with two
 * throwaway modules, a verifier stand-in and two participants over the real signalling.
 *
 * What must hold:
 *   - /capabilities names the page; a second module offering one is ignored, with a warning.
 *   - Every participant gets a ticket of its own with `ready`, and only then.
 *   - The ticket stands for the call, not the person: role, mode, wallet, group, duration, day.
 *   - It can be looked at, and spent once; a made-up one is nothing.
 *   - Only the module whose page it is may use it.
 *   - No ticket in the log.
 *
 * Usage: npm run test:after-call
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { verifierResults, sessionForWebhook } from './lib/verifier-results.mjs';

const VERIFIER_PORT = 3995;
const APP_PORT = 3996;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-after-call-'));
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };

// ── The modules: one shows a page after the call, the other would like to as well ─────────────
function module(id, alias) {
  const dir = join(work, id);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: id, version: '0.0.1', main: 'index.js',
    whosit: { id, coreApi: '^1', features: [{ id, title: 'Demo' }], clientAliases: [alias] },
  }));
  writeFileSync(join(dir, 'index.js'), `
module.exports.register = () => ({
  afterCall: { path: "/${alias}/" },
  routes(r, ctx) {
    r.get('/pruefen', (req, res) => res.json({ facts: ctx.afterCall ? ctx.afterCall.check(String(req.query.t || '')) : 'no port' }));
    r.get('/einloesen', (req, res) => res.json({ facts: ctx.afterCall ? ctx.afterCall.redeem(String(req.query.t || '')) : 'no port' }));
  },
});
`);
  return dir;
}
const nach = module('demo-nach', 'nach');
const andere = module('demo-andere', 'andere');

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
    EUDI_EDITION: 'community', EUDI_PRO_MODULE: '', EUDI_MODULES: `${nach},${andere}`, EUDI_FEATURES_OFF: '', EUDI_PROMO_ALL_PRO: '',
    EUDI_DATA_DIR: work, EUDIPLO_BASE_URL: `http://127.0.0.1:${VERIFIER_PORT}`, EUDIPLO_CLIENT_ID: 't', EUDIPLO_CLIENT_SECRET: 'ts',
    EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
app.stdout.on('data', (d) => log.push(d.toString()));
app.stderr.on('data', (d) => log.push(d.toString()));
const A = `http://127.0.0.1:${APP_PORT}`;
const get = async (p) => (await fetch(`${A}${p}`)).json();
const clients = [];
const today = new Date().toISOString().slice(0, 10);

try {
  await new Promise((r) => verifier.listen(VERIFIER_PORT, r));
  for (let t = Date.now(); ; ) {
    try { if ((await fetch(`${A}/health`)).ok) break; } catch {}
    if (Date.now() - t > 30000) throw new Error(log.join(''));
    await new Promise((r) => setTimeout(r, 250));
  }

  console.log('\nThe page');
  check('/capabilities names the first module\'s page', JSON.stringify((await get('/capabilities')).afterCall) === '{"path":"/nach/"}', JSON.stringify((await get('/capabilities')).afterCall));
  check('the second module\'s is ignored, with a warning', /"demo-andere": afterCall ignored/.test(log.join('')));

  // The host shares their name (wallet), the guest takes part anonymously.
  const roomId = randomUUID();
  const host = participant(roomId); clients.push(host);
  const joined = await host.wait('auth');
  host.send({ type: 'set-config', mode: 'video', requestedAttrs: [], disclosedAttrs: ['given_name', 'family_name'] });
  await present(await host.wait('auth', (m) => m.uri !== joined.uri), { given_name: 'Hanna', family_name: 'Host' });
  await host.wait('status', (m) => m.self.verified);
  const guest = participant(roomId); clients.push(guest);
  await guest.wait('status', (m) => m.self.verified);
  check('no ticket before the call starts', !host.seen.some((m) => 'afterCall' in m) && !guest.seen.some((m) => 'afterCall' in m));
  host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
  const hr = await host.wait('ready');
  const gr = await guest.wait('ready');

  console.log('\nA ticket each, with `ready`');
  check('the host gets one', /^[\w-]{43}$/.test(hr.afterCall ?? ''), JSON.stringify(hr));
  check('the guest gets another', /^[\w-]{43}$/.test(gr.afterCall ?? '') && gr.afterCall !== hr.afterCall);

  console.log('\nWhat it stands for');
  check('a made-up ticket: nothing', (await get('/nach/pruefen?t=' + 'x'.repeat(43))).facts === null);
  const hf = (await get(`/nach/pruefen?t=${hr.afterCall}`)).facts;
  check('the host: caller, video, with the wallet, two people, today', hf && hf.role === 'caller' && hf.mode === 'video' && hf.wallet === true && hf.group === false && hf.day === today && hf.seconds >= 0, JSON.stringify(hf));
  check('…and nothing else', hf && Object.keys(hf).sort().join() === 'day,group,mode,role,seconds,wallet', JSON.stringify(hf));
  const gf = (await get(`/nach/pruefen?t=${gr.afterCall}`)).facts;
  check('the guest: callee, anonymous', gf && gf.role === 'callee' && gf.wallet === false, JSON.stringify(gf));
  check('another module cannot use it', (await get(`/andere/pruefen?t=${hr.afterCall}`)).facts === null);

  console.log('\nSpent once');
  guest.send({ type: 'hangup' });
  await host.wait('hangup');
  const spent = (await get(`/nach/einloesen?t=${gr.afterCall}`)).facts;
  check('the guest\'s ticket, after hanging up', spent && spent.role === 'callee', JSON.stringify(spent));
  check('not twice', (await get(`/nach/einloesen?t=${gr.afterCall}`)).facts === null);
  check('and not even to look at', (await get(`/nach/pruefen?t=${gr.afterCall}`)).facts === null);
  check('the host\'s still works', (await get(`/nach/einloesen?t=${hr.afterCall}`)).facts?.role === 'caller');

  console.log('\nThe log');
  check('no ticket in the log', !log.join('').includes(hr.afterCall) && !log.join('').includes(gr.afterCall));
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
