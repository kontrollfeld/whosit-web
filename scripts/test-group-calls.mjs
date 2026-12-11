// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Group calls end to end, over the real protocol against a real server (no browser, no EUDIPLO).
 *
 * The case that broke (2026-12-11): a scheduled group call. Every guest comes through the SAME
 * guest link, and that link used to own the one guest seat — so each newcomer took the seat of the
 * guest before them and threw that guest out. The "Gruppenanruf" choice did not even travel in the
 * invitation, so a scheduled room never became a group room at all.
 *
 * Checked here, for a scheduled group call and for an ad-hoc one alike:
 *   - several guests through one link, each on a seat of their own, nobody thrown out
 *   - a call that is running takes a late guest, without the others agreeing again
 *   - a full room says so (roomFull) and turns the next one away
 *   - the same browser resumes its seat; a dropped guest's seat goes to a newcomer
 *   - the host link still owns the host seat
 * and, as the counter-proof, that a scheduled call for two keeps its rule: the guest link owns the
 * guest seat and takes it over.
 *
 * Empty attribute sets (everyone anonymous) keep EUDIPLO out of it, as in test-invite.mjs; seats,
 * roles, consent and the connect gate run through the same code either way.
 *
 * Usage: npm run test:group
 */
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const PORT = 3971;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'test-invite-secret-do-not-use-in-production';
const MAX = 4;

let failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failures++;
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64urlJson = (s) => JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

const sockets = [];
/** One browser tab: joins on open and keeps every message it receives. */
function tab({ roomId, inv, clientId, arrival }) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  sockets.push(ws);
  const seen = [];
  let onEntered;
  const entered = new Promise((r) => { onEntered = r; });
  const t = {
    ws, seen, clientId,
    send: (o) => ws.send(JSON.stringify(o)),
    last: (type, pred = () => true) => [...seen].reverse().find((m) => m.type === type && pred(m)),
    has: (type) => seen.some((m) => m.type === type),
    count: (type) => seen.filter((m) => m.type === type).length,
    async wait(type, pred = () => true, ms = 8000) {
      const hit = t.last(type, pred);
      if (hit) return hit;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { ws.off('message', on); reject(new Error(`${clientId}: timed out waiting for ${type}`)); }, ms);
        const on = (raw) => {
          let m; try { m = JSON.parse(raw.toString()); } catch { return; }
          if (m.type === type && pred(m)) { clearTimeout(timer); ws.off('message', on); resolve(m); }
        };
        ws.on('message', on);
      });
    },
    /** The first answer to the join: joined, or why not. */
    entered,
    close: () => { try { ws.close(); } catch {} },
  };
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    seen.push(m);
    if (['joined', 'invite-invalid', 'room-full', 'error'].includes(m.type) && !t.first) {
      t.first = m;
      onEntered(m);
    }
  });
  ws.on('open', () => t.send({ type: 'join', roomId, clientId, inv, arrival }));
  return t;
}
async function enter(opts) {
  const t = tab(opts);
  await Promise.race([t.entered, sleep(8000).then(() => { throw new Error(`${opts.clientId}: no answer to the join`); })]);
  await sleep(200); // the status broadcast that follows the join
  return t;
}
const status = (t) => t.last('status');
const kicked = (t) => t.has('session-taken-over') || t.ws.readyState !== WebSocket.OPEN;

async function mint(body) {
  const r = await fetch(`${BASE}/invite`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

const server = spawn('npx', ['tsx', 'src/server.ts'], {
  detached: true,
  env: {
    ...process.env,
    PORT: String(PORT),
    EUDI_INVITE_SECRET: SECRET,
    // Group calls need multi-party, which is in Community.
    EUDI_EDITION: 'community',
    EUDI_MAX_PARTICIPANTS: String(MAX),
    PUBLIC_URL: BASE,
    EUDIPLO_BASE_URL: 'http://127.0.0.1:1', // deliberately unreachable — must never be needed
    EUDI_PRO_MODULE: '', EUDI_PROMO_ALL_PRO: '', EUDI_STAFF_SECRET: '', EUDI_HOST_ALLOWLIST: '', EUDI_HOST_FILE: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
server.stdout.on('data', (d) => serverLog.push(d.toString()));
server.stderr.on('data', (d) => serverLog.push(d.toString()));

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch {}
    if (i > 125) throw new Error(`the server did not start:\n${serverLog.join('')}`);
    await sleep(200);
  }
  const now = Date.now();
  const soon = { start: new Date(now + 5 * 60_000).toISOString(), end: new Date(now + 65 * 60_000).toISOString() };
  const anon = { mode: 'chat', requestedAttrs: [], disclosedAttrs: [] };

  // ---------------------------------------------------------------------------------------------
  console.log('\nScheduled group call: issuing');
  const { status: st, json: inv } = await mint({ ...anon, ...soon, openRoom: true });
  check('POST /invite with openRoom answers 200', st === 200, `status=${st}`);
  check('the answer says it is a group call', inv?.openRoom === true, JSON.stringify(inv?.openRoom));
  const hp = b64urlJson(inv.hostToken.split('.')[0]);
  const gp = b64urlJson(inv.guestToken.split('.')[0]);
  check('both links carry the group mark, under the signature', hp.g === true && gp.g === true, JSON.stringify({ host: hp.g, guest: gp.g }));

  console.log('\nScheduled group call: two guests through the same link');
  const host = await enter({ roomId: inv.room, inv: inv.hostToken, clientId: 'sg-host' });
  check('the host enters as host', host.first.type === 'joined' && host.first.role === 'caller', JSON.stringify(host.first));
  check('the room is a group room', status(host)?.openRoom === true, JSON.stringify(status(host)?.openRoom));
  const gA = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-a' });
  check('guest A enters as guest', gA.first.type === 'joined' && gA.first.role === 'callee', JSON.stringify(gA.first));
  const gB = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-b' });
  check('guest B enters as guest', gB.first.type === 'joined' && gB.first.role === 'callee', JSON.stringify(gB.first));
  await sleep(300);
  check('guest A is NOT thrown out by guest B (the reported bug)', !kicked(gA), gA.seen.map((m) => m.type).join(','));
  check('A and B hold different seats', gA.first.peerId !== gB.first.peerId);
  check('the host sees both guests', status(host)?.peers?.length === 2, JSON.stringify(status(host)?.peers?.length));

  console.log('\nScheduled group call: connecting');
  for (const t of [host, gA, gB]) t.send({ type: 'confirm' });
  await Promise.all([host, gA, gB].map((t) => t.wait('ready')));
  check('host, A and B are connected', [host, gA, gB].every((t) => t.has('ready')));
  check('the values are revealed', status(host)?.revealed === true);
  check('a seat is still free (3 of 4)', status(host)?.roomFull === false, JSON.stringify(status(host)?.roomFull));

  console.log('\nScheduled group call: a late guest joins the running call');
  const readyHostBefore = host.count('ready');
  const gC = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-c' });
  check('guest C gets in although the call is running', gC.first.type === 'joined' && gC.first.role === 'callee', JSON.stringify(gC.first));
  await sleep(300);
  check('nobody is thrown out', ![host, gA, gB].some(kicked));
  check('the others keep their agreement', [host, gA, gB].every((t) => status(t)?.self?.confirmed === true),
    JSON.stringify([host, gA, gB].map((t) => status(t)?.self?.confirmed)));
  check('the room now reports full (4 of 4)', status(host)?.roomFull === true, JSON.stringify(status(host)?.roomFull));
  gC.send({ type: 'confirm' });
  await gC.wait('ready');
  await sleep(200);
  check('C is connected after agreeing', gC.has('ready'));
  check('the host is told to connect to C as well', host.count('ready') > readyHostBefore);

  console.log('\nScheduled group call: full, reload, drop-out');
  const gD = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-d' });
  check('a fifth person is turned away', gD.first.type === 'room-full', JSON.stringify(gD.first));
  check('which throws nobody out', ![host, gA, gB, gC].some(kicked));
  gD.close();

  const aPeer = gA.first.peerId;
  gA.close();
  await sleep(300);
  const gA2 = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-a' });
  check('A reloads and gets the same seat back', gA2.first.type === 'joined' && gA2.first.peerId === aPeer, `${aPeer} -> ${gA2.first.peerId}`);
  check('nobody else loses their seat over it', ![host, gB, gC].some(kicked));

  gB.close();
  await sleep(300);
  const gE = await enter({ roomId: inv.room, inv: inv.guestToken, clientId: 'sg-guest-e' });
  check("B dropped out: a newcomer gets B's seat instead of 'room full'", gE.first.type === 'joined' && gE.first.role === 'callee', JSON.stringify(gE.first));
  check('the ones still there are untouched', ![host, gA2, gC].some(kicked));

  console.log('\nScheduled group call: the host link and the pinned arrangement');
  host.send({ type: 'set-config', ...anon, openRoom: false });
  await sleep(300);
  check('the host cannot turn the group call off afterwards', status(host)?.openRoom === true);
  const host2 = await enter({ roomId: inv.room, inv: inv.hostToken, clientId: 'sg-host-new-device' });
  check('the host link from another device takes the host seat', host2.first.type === 'joined' && host2.first.role === 'caller', JSON.stringify(host2.first));
  await sleep(300);
  check('the old host tab is told so', kicked(host));
  check('the guests stay', ![gA2, gC, gE].some(kicked));

  // ---------------------------------------------------------------------------------------------
  console.log('\nScheduled call for two (unchanged): the guest link owns the guest seat');
  const one = await mint({ ...anon, ...soon });
  check('no group mark without openRoom', b64urlJson(one.json.guestToken.split('.')[0]).g === undefined && one.json.openRoom === false);
  const oHost = await enter({ roomId: one.json.room, inv: one.json.hostToken, clientId: 'one-host' });
  const o1 = await enter({ roomId: one.json.room, inv: one.json.guestToken, clientId: 'one-guest-1' });
  check('the room is not a group room', status(oHost)?.openRoom === false);
  const o2 = await enter({ roomId: one.json.room, inv: one.json.guestToken, clientId: 'one-guest-2' });
  await sleep(300);
  check('the second holder of the link takes over the guest seat', o2.first.type === 'joined' && o2.first.peerId === o1.first.peerId, JSON.stringify(o2.first));
  check('and the first is told so', kicked(o1));
  check('the host still sees exactly one guest', status(oHost)?.peers?.length === 1, JSON.stringify(status(oHost)?.peers?.length));

  console.log('\nNo EUDIPLO needed for scheduled calls with nothing to present');
  check('the server contacted no verifier', !serverLog.join('').includes('[eudiplo] offer'));

  // ---------------------------------------------------------------------------------------------
  // (An ad-hoc room starts with the defaults, family name both ways, until the host's set-config —
  // so its first offer may reach for the (unreachable) verifier. That is fine and not checked.)
  console.log('\nAd-hoc group call');
  const room = `adhoc-group-${now}`;
  const aHost = await enter({ roomId: room, clientId: 'ag-host', arrival: 'creator' });
  check('the creator is the host', aHost.first.role === 'caller', JSON.stringify(aHost.first));
  aHost.send({ type: 'set-config', ...anon, openRoom: true });
  await aHost.wait('status', (m) => m.openRoom === true && m.disclosedAttrs.length === 0);
  check('"Gruppenanruf" makes it a group room', status(aHost).openRoom === true);
  const a1 = await enter({ roomId: room, clientId: 'ag-guest-1', arrival: 'invited' });
  const a2 = await enter({ roomId: room, clientId: 'ag-guest-2', arrival: 'invited' });
  check('two guests get in', a1.first.role === 'callee' && a2.first.role === 'callee', JSON.stringify([a1.first, a2.first]));
  check('nobody is thrown out', ![aHost, a1, a2].some(kicked));
  for (const t of [aHost, a1, a2]) t.send({ type: 'confirm' });
  await Promise.all([aHost, a1, a2].map((t) => t.wait('ready')));
  check('all three are connected', [aHost, a1, a2].every((t) => t.has('ready')));
  const a3 = await enter({ roomId: room, clientId: 'ag-guest-3', arrival: 'invited' });
  check('a late guest gets into the running call', a3.first.type === 'joined', JSON.stringify(a3.first));
  a3.send({ type: 'confirm' });
  await a3.wait('ready');
  check('and is connected after agreeing', a3.has('ready'));
  const a4 = await enter({ roomId: room, clientId: 'ag-guest-4', arrival: 'invited' });
  check('the fifth is turned away', a4.first.type === 'room-full', JSON.stringify(a4.first));
  a4.close();
  const a2peer = a2.first.peerId;
  check('the room is full (4 of 4)', status(aHost)?.roomFull === true, JSON.stringify(status(aHost)?.roomFull));
  a2.send({ type: 'hangup' });
  const gone = await aHost.wait('hangup', (m) => m.from === a2peer, 5000).catch(() => null);
  check('the host learns that a guest hung up', !!gone);
  const after = await aHost.wait('status', (m) => m.peers.length === 2, 3000).catch(() => null);
  check('and gets the new state: the guest is gone from the list', !!after, JSON.stringify(status(aHost)?.peers?.length));
  check('and a seat is free again (the invitation card comes back)', after?.roomFull === false, JSON.stringify(after?.roomFull));
  check('the others stay connected', ![aHost, a1, a3].some(kicked));
  a2.close();
  const a5 = await enter({ roomId: room, clientId: 'ag-guest-5', arrival: 'invited' });
  check('the free seat can be taken', a5.first.type === 'joined', JSON.stringify(a5.first));

  console.log('\nAd-hoc call for two (unchanged)');
  const pair = `adhoc-pair-${now}`;
  const pHost = await enter({ roomId: pair, clientId: 'ap-host', arrival: 'creator' });
  pHost.send({ type: 'set-config', ...anon, openRoom: false });
  await pHost.wait('status', (m) => m.disclosedAttrs.length === 0);
  const p1 = await enter({ roomId: pair, clientId: 'ap-guest-1', arrival: 'invited' });
  const p2 = await enter({ roomId: pair, clientId: 'ap-guest-2', arrival: 'invited' });
  check('the guest gets in', p1.first.role === 'callee', JSON.stringify(p1.first));
  check('a second guest is turned away', p2.first.type === 'room-full', JSON.stringify(p2.first));
  check('the first guest stays', !kicked(p1));
} catch (e) {
  failures++;
  console.error('\nAborted:', e.message);
  if (serverLog.length) console.error(serverLog.join('').slice(-3000));
} finally {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  if (server.pid) { try { process.kill(-server.pid, 'SIGKILL'); } catch {} }
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
