// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a refusal, a changed mind and a late answer may lead to (security audit 2026-12-28).
 *
 *   - group call: whoever declines leaves; the call of the others goes on;
 *   - call for two: a refusal voids the other side's agreement, so the one who refused cannot
 *     agree afterwards and receive what was not to be shared;
 *   - a host who shows less than before, down to nothing, is not shown by the older presentation,
 *     nor by an answer to the older request;
 *   - signalling is reachable on "/" only, and with EUDI_PROXY_SECRET only through the proxy.
 *
 * Against the real server and a stand-in for the verifier.
 *
 * Usage: npm run test:call-end
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { verifierResults } from './lib/verifier-results.mjs';

const VERIFIER_PORT = 4021, APP_PORT = 4022, PROXY_PORT = 4023;
const PROXY_SECRET = 'invented-secret-for-this-test-only-0123';
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const offers = new Map(), deleted = new Set(), results = verifierResults();
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const verifier = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname, body = await readBody(req);
  if (p === '/api/oauth2/token') return json(res, 200, { access_token: 'test-token' });
  if (p === '/api/verifier/config') {
    // Slow for the given name alone, as when the verifier is saving something else.
    if (/"given_name"/.test(body) && !/"family_name"/.test(body)) await sleep(400);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/verifier/offer') {
    const id = randomUUID(); offers.set(id, JSON.parse(body).webhook.url);
    return json(res, 200, { uri: `openid4vp://${id}`, crossDeviceUri: `openid4vp://${id}`, session: id });
  }
  const id = p.split('/').pop();
  if (req.method === 'DELETE') { deleted.add(id); res.writeHead(204); return res.end(); }
  if (p.startsWith('/api/session/')) return json(res, 200, results.lookup(id));
  return json(res, 404, {});
});

const start = (port, env) => spawn('npx', ['tsx', 'src/server.ts'], {
  detached: true, stdio: 'ignore',
  env: {
    ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`, EUDI_EDITION: 'community', EUDI_MODULES: '', EUDI_PRO_MODULE: '',
    EUDI_WRP_POLICY: 'p2p-call', EUDI_HOST_ALLOWLIST: '', EUDI_HOST_FILE: '', EUDI_FEATURES_OFF: '',
    EUDIPLO_BASE_URL: `http://127.0.0.1:${VERIFIER_PORT}`, EUDIPLO_CLIENT_ID: 'test-tenant', EUDIPLO_CLIENT_SECRET: 'test-tenant-secret', ...env,
  },
});
const apps = [start(APP_PORT, {}), start(PROXY_PORT, { EUDI_PROXY_SECRET: PROXY_SECRET })];

const sockets = [];
async function person(roomId, arrival, clientId = randomUUID()) {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}`), seen = [];
  sockets.push(ws);
  ws.on('message', (raw) => seen.push(JSON.parse(raw.toString())));
  await new Promise((r, no) => { ws.on('open', r); ws.on('error', no); });
  const c = {
    ws, seen, send: (o) => ws.send(JSON.stringify(o)),
    last: (type) => seen.filter((m) => m.type === type).pop(),
    async wait(type, pred = () => true, ms = 6000) {
      for (const t0 = Date.now(); ; await sleep(20)) {
        const hit = seen.filter((m) => m.type === type && pred(m)).pop();
        if (hit) return hit;
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${type}`);
      }
    },
  };
  c.send({ type: 'join', roomId, clientId, arrival, modes: ['video', 'audio', 'chat', 'inperson'] });
  await c.wait('joined'); await c.wait('status');
  return c;
}
const sessionOf = (auth) => auth.uri.split('//')[1];
/** The wallet answers the request `auth` with these claims. */
async function answer(auth, claims) {
  const id = sessionOf(auth), presented = { session: id, status: 'completed', credentials: [{ values: [claims] }] };
  results.record(id, presented);
  return (await fetch(offers.get(id), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(presented) })).status;
}
const HANNA = { given_name: 'Hanna', family_name: 'Hostmann' }, GUSTAV = { given_name: 'Gustav', family_name: 'Gastmann' };
async function show(p, claims) { await answer(await p.wait('auth'), claims); await p.wait('status', (m) => m.self.verified); }
const values = (p) => (p.last('status').peers ?? []).some((x) => x.name || x.claims);

try {
  await new Promise((r) => verifier.listen(VERIFIER_PORT, r));
  for (const port of [APP_PORT, PROXY_PORT]) {
    for (const t0 = Date.now(); ; await sleep(200)) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
      if (Date.now() - t0 > 25000) throw new Error(`server on ${port} unreachable`);
    }
  }

  console.log('\nA group call goes on when somebody declines');
  {
    const room = randomUUID();
    const host = await person(room, 'creator');
    host.send({ type: 'set-config', mode: 'chat', openRoom: true, requestedAttrs: ['family_name'], disclosedAttrs: ['family_name'] });
    await show(host, HANNA);
    const early = await person(room, 'invited');
    early.send({ type: 'decline' });
    await host.wait('status', (m) => m.peers.length === 0 && host.seen.length > 3);
    check('a host waiting alone goes on waiting', !host.last('declined') && !host.last('hangup'), JSON.stringify(host.seen.map((m) => m.type)));
    const guest = await person(room, 'invited'); await show(guest, GUSTAV);
    host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
    await host.wait('ready'); await guest.wait('ready');
    const third = await person(room, 'invited');
    await host.wait('status', (m) => m.peers.length === 2);
    third.send({ type: 'decline' });
    await host.wait('status', (m) => m.peers.length === 1);
    await sleep(100);
    check('nobody is told that the call ended', ![host, guest].some((p) => p.last('declined') || p.last('hangup')), '');
    check('the seat is free, the two are still connected', values(host) && values(guest), JSON.stringify(host.last('status').peers));
    guest.send({ type: 'decline' });
    check('one they were connected to: told like a hangup, with the name of who left', (await host.wait('hangup')).from && !host.last('declined'));
  }
  {
    const room = randomUUID();
    const host = await person(room, 'creator');
    host.send({ type: 'set-config', mode: 'chat', openRoom: true, requestedAttrs: ['family_name'], disclosedAttrs: ['family_name'] });
    const guest = await person(room, 'invited');
    host.send({ type: 'hangup' });
    check('a guest still waiting learns that the host has left', !!(await guest.wait('hangup')).from);
  }

  console.log('\nIn person: one side finishes, the other is told');
  for (const openRoom of [false, true]) {
    const room = randomUUID();
    const host = await person(room, 'creator');
    host.send({ type: 'set-config', mode: 'inperson', openRoom, requestedAttrs: ['family_name'], disclosedAttrs: ['family_name'] });
    await show(host, HANNA);
    const guest = await person(room, 'invited'); await show(guest, GUSTAV);
    host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
    await host.wait('ready'); await guest.wait('ready');
    guest.send({ type: 'hangup' });
    check(`the host page hears it (${openRoom ? 'more guests allowed' : 'two people'})`, !!(await host.wait('hangup')).from);
  }

  console.log('\nA call for two: refused is refused');
  for (const closed of [false, true]) {
    const room = randomUUID();
    const host = await person(room, 'creator'); await show(host, HANNA);
    const guest = await person(room, 'invited'); await show(guest, GUSTAV);
    host.send({ type: 'confirm' });
    await guest.wait('status', (m) => m.peers[0]?.confirmed);
    guest.send({ type: 'decline' });
    await host.wait('declined');
    if (closed) { host.ws.close(); await guest.wait('peer-away'); }
    guest.send({ type: 'confirm' });
    await guest.wait('status', (m) => m.self.confirmed);
    await sleep(100);
    check(`agreeing afterwards reveals nothing (the other page ${closed ? 'closed' : 'open'})`, !values(guest) && !guest.last('ready'), JSON.stringify(guest.last('status').peers));
    if (!closed) { host.send({ type: 'confirm' }); await guest.wait('ready'); check('two who both agree anew are connected', values(guest)); }
  }

  console.log('\nA host who shows less than before');
  for (const late of [false, true]) {
    const room = randomUUID();
    const host = await person(room, 'creator');
    host.send({ type: 'set-config', mode: 'chat', requestedAttrs: [], disclosedAttrs: ['given_name', 'family_name'] });
    await host.wait('status', (m) => m.disclosedAttrs.length === 2);
    await sleep(150);
    const older = host.last('auth');
    if (!late) { await answer(older, HANNA); await host.wait('status', (m) => m.self.verified); }
    host.send({ type: 'set-config', mode: 'chat', requestedAttrs: [], disclosedAttrs: [] });
    await host.wait('status', (m) => m.disclosedAttrs.length === 0 && m.self.verified);
    // Taken without a complaint and dropped: what follows shows that it changed nothing.
    if (late) check('an answer to the older request is acknowledged', await answer(older, HANNA) === 200);
    const guest = await person(room, 'invited');
    host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
    const ready = await guest.wait('ready');
    check(`anonymous stays anonymous (${late ? 'answered after' : 'presented before'} the change)`, !values(guest) || !JSON.stringify([guest.last('status'), ready]).includes('Hanna'), JSON.stringify(guest.last('status').peers));
    check('nor by the name in "ready"', !JSON.stringify(ready).includes('Hanna'), JSON.stringify(ready.peers));
    if (late) { await sleep(100); check('its session is deleted at the verifier', deleted.has(sessionOf(older))); }
  }
  {
    const room = randomUUID(), host = await person(room, 'creator'); // asked for the family name only
    await show(host, HANNA);
    const guest = await person(room, 'invited'); await show(guest, GUSTAV);
    host.send({ type: 'confirm' }); guest.send({ type: 'confirm' });
    await guest.wait('ready');
    const seen = JSON.stringify(guest.seen);
    check('an answer with more than was asked: the rest is not kept', seen.includes('Hostmann') && !seen.includes('Hanna'), JSON.stringify(guest.last('status').peers));
  }

  console.log('\nTwo changes in a row, the first one slow to be saved');
  {
    const host = await person(randomUUID(), 'creator');
    await host.wait('auth');
    host.send({ type: 'set-config', mode: 'chat', requestedAttrs: [], disclosedAttrs: ['given_name'] });
    host.send({ type: 'set-config', mode: 'chat', requestedAttrs: [], disclosedAttrs: ['given_name', 'family_name'] });
    await host.wait('status', (m) => m.disclosedAttrs.length === 2);
    await sleep(700);
    const shown = host.last('auth');
    check('the code on the screen still works', !deleted.has(sessionOf(shown)), 'its session was deleted');
    await answer(shown, HANNA);
    check('…and signs the person in', await host.wait('status', (m) => m.self.verified, 2000).then(() => true, () => false));
  }

  console.log('\nThe ways in');
  const upgrade = (port, path, headers = {}) => new Promise((r) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.on('open', () => { ws.close(); r('open'); }); ws.on('error', (e) => r(e.message));
  });
  for (const path of ['/health', '/webhook/x', '/capabilities']) check(`no signalling on ${path}`, (await upgrade(APP_PORT, path)) !== 'open');
  check('it is on /', (await upgrade(APP_PORT, '/?x=1')) === 'open');
  const get = async (path, headers = {}) => (await fetch(`http://127.0.0.1:${PROXY_PORT}${path}`, { headers })).status;
  const through = { 'x-proxy-secret': PROXY_SECRET };
  check('past the proxy: no page, no signalling', await get('/') === 403 && await get('/capabilities') === 403 && (await upgrade(PROXY_PORT, '/')) !== 'open');
  check('a wrong value is no better', await get('/', { 'x-proxy-secret': 'x' }) === 403);
  check('through it: both', await get('/', through) === 200 && (await upgrade(PROXY_PORT, '/', through)) === 'open');
  check('the container\'s own health check still works', await get('/health') === 200);
} catch (e) { console.error(`\n✗ ${e.stack}`); failures++; } finally {
  for (const ws of sockets) try { ws.terminate(); } catch {}
  for (const a of apps) try { process.kill(-a.pid, 'SIGKILL'); } catch {}
  verifier.close();
}
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
