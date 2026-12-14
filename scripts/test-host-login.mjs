// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Host sign-in on a tenant instance — end to end.
 *
 * WHY A VERIFIER OF ITS OWN INSTEAD OF deploy/mock-eudiplo: the development mock ALWAYS sends
 * both given and family name, no matter what was asked for. A real wallet presents only what the
 * DCQL asks for. The bug this test guards against lived in exactly that gap: offer creation
 * received the list the client wanted instead of the enforced one, the wallet was asked only for
 * `family_name`, and the gate rejected its own operator. Against the mock, that would have been green.
 *
 * The verifier here therefore releases only claims that were genuinely requested — and makes the
 * question itself checkable.
 *
 * Usage: npm run test:hostlogin
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { verifierResults } from './lib/verifier-results.mjs';

const VERIFIER_PORT = 3982;
const GATED_PORT = 3983;
const OPEN_PORT = 3984;
const GATED = `http://127.0.0.1:${GATED_PORT}`;
const OPEN = `http://127.0.0.1:${OPEN_PORT}`;

let failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failures++;
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- Verifier ----
/** requestId -> DCQL, so the test can check WHAT was asked for. */
const configs = new Map();
/** offerId → { webhook, requestId } */
/** Verifier configs EUDIPLO 9.1 would refuse — must stay empty. */
const configRejections = [];
const offers = new Map();

const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

/**
 * The DCQL rules EUDIPLO 8.0.2 and 9.1 enforce on POST /verifier/config (read off its OpenAPI schema,
 * every level `additionalProperties: false`). Returns the first violation, or null.
 */
function dcqlViolation(dcql) {
  const only = (o, keys) => Object.keys(o ?? {}).find((k) => !keys.includes(k));
  for (const c of dcql?.credentials ?? []) {
    const claimKeys = c.format === 'mso_mdoc' ? ['id', 'path', 'values', 'intent_to_retain'] : ['id', 'path', 'values'];
    for (const cl of c.claims ?? []) { const k = only(cl, claimKeys); if (k) return `${c.format} claim: unknown key ${k}`; }
    for (const ta of c.trusted_authorities ?? []) {
      if (ta.type === 'etsi_tl' && (ta.values ?? []).some((v) => typeof v !== 'object')) return 'etsi_tl values must be objects';
    }
  }
  for (const s of dcql?.credential_sets ?? []) { const k = only(s, ['options', 'required']); if (k) return `credential_sets: unknown key ${k}`; }
  return null;
}

const verifier = http.createServer(async (req, res) => {
  const p = new URL(req.url, `http://127.0.0.1:${VERIFIER_PORT}`).pathname;
  if (req.method === 'POST' && p === '/api/oauth2/token') return json(res, 200, { access_token: 'test-token' });
  if (req.method === 'POST' && /^\/api\/client\/[^/]+\/rotate-secret$/.test(p)) return json(res, 200, { secret: 'test-secret' });
  if (req.method === 'POST' && p === '/api/verifier/config') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const bad = dcqlViolation(body?.dcql_query);
    if (bad) { configRejections.push(bad); return json(res, 400, { error: bad }); }
    if (body?.id) configs.set(body.id, body.dcql_query);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/verifier/offer') {
    const body = JSON.parse((await readBody(req)) || '{}');
    if (!body?.webhook?.url) return json(res, 400, { error: 'missing webhook.url' });
    const id = randomUUID();
    offers.set(id, { webhook: body.webhook.url, requestId: body.requestId });
    const uri = `http://127.0.0.1:${VERIFIER_PORT}/simulate/${id}`;
    return json(res, 200, { uri, crossDeviceUri: uri, session: id });
  }
  if (req.method === 'GET' && p.startsWith('/api/session/')) return json(res, 200, results.lookup(p.split('/').pop()));
  if (req.method === 'DELETE' && p.startsWith('/api/session/')) { res.writeHead(204); return res.end(); }
  return json(res, 404, { error: 'not found' });
});
const results = verifierResults();

/** Extract the offer identifier from the wallet URI. */
const offerIdOf = (uri) => String(uri).split('/').pop();

/** Which claims does the DCQL for this offer ask for? The last path element is the field name. */
function requestedClaims(offerId) {
  const dcql = configs.get(offers.get(offerId)?.requestId);
  const out = new Set();
  for (const c of dcql?.credentials ?? []) {
    for (const cl of c.claims ?? []) out.add(String(cl.path[cl.path.length - 1]));
  }
  return out;
}

/**
 * Present like a real wallet: ONLY the requested fields, everything else is withheld.
 * That is precisely what distinguishes this verifier from the development mock.
 */
async function present(offerId, identity) {
  const offer = offers.get(offerId);
  if (!offer) throw new Error(`unknown offer ${offerId}`);
  const wanted = requestedClaims(offerId);
  const values = {};
  for (const [k, v] of Object.entries(identity)) if (wanted.has(k)) values[k] = v;
  const body = { status: 'completed', credentials: [{ values: [values] }] };
  results.record(offerId, body);
  const r = await fetch(offer.webhook, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, sent: Object.keys(values) };
}

// ------------------------------------------------------------------ Client ----
/**
 * A participant as an object: collects every message and allows targeted waiting.
 * Without that collection a test would miss a message that arrives before the wait begins.
 */
function participant(port, { roomId, clientId, wantAuth, inv, arrival, hostSession }) {
  const seen = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const p = {
    ws, seen,
    send: (o) => ws.send(JSON.stringify(o)),
    /** The last message of a type that satisfies the predicate (retrospectively too). */
    find: (type, pred = () => true) => [...seen].reverse().find((m) => m.type === type && pred(m)),
    async wait(type, pred = () => true, ms = 6000) {
      const hit = p.find(type, pred);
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
    close: () => ws.close(),
  };
  ws.on('message', (raw) => { try { seen.push(JSON.parse(raw.toString())); } catch {} });
  ws.on('open', () => p.send({ type: 'join', roomId, clientId, wantAuth, inv, arrival, hostSession }));
  return p;
}

const room = () => randomUUID(); // satisfies /^[A-Za-z0-9_-]{8,64}$/

/** The `auth` that came after `prev` — the next offer, not the one already answered. */
async function nextAuth(p, prev, ms = 6000) {
  return p.wait('auth', (m) => offerIdOf(m.uri) !== offerIdOf(prev.uri), ms);
}

/** Sign in on the gated instance and then show the ID for the call: two presentations. */
async function signInAndPresent(p, identity) {
  const login = await p.wait('auth');
  await present(offerIdOf(login.uri), identity);
  const admitted = await p.wait('host-admitted');
  const forCall = await nextAuth(p, login);
  await present(offerIdOf(forCall.uri), identity);
  await p.wait('status', (m) => m.self?.verified === true);
  return admitted.session;
}

// ------------------------------------------------------------------ Server ----
const logs = new Map();

/**
 * Report an occupied port immediately instead of interrogating SOMEONE ELSE'S server.
 *
 * Without this the test can run against servers left over from an earlier run and report
 * timeouts with no visible cause — the checks then say nothing about the code you have just
 * changed.
 */
async function assertPortFree(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) });
    if (r) throw new Error(
      `Port ${port} is occupied — a server is already answering there. Probably a leftover ` +
      `from an earlier run: "pkill -f 'tsx src/server.ts'".`,
    );
  } catch (e) {
    if (String(e?.message || '').startsWith(`Port ${port}`)) throw e;
    // Connection refused = free, which is exactly what we want.
  }
}

function startServer(port, extraEnv) {
  const base = `http://127.0.0.1:${port}`;
  // detached: `npx` is only the wrapper; signalling it leaves the actual Node process alive.
  // Servers left behind that way skew the next run. With a process group
  // of its own, the signal at the end reaches the whole chain.
  const s = spawn('npx', ['tsx', 'src/server.ts'], {
    detached: true,
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: base,
      EUDI_EDITION: 'community',
      EUDIPLO_BASE_URL: `http://127.0.0.1:${VERIFIER_PORT}`,
      EUDIPLO_CLIENT_ID: 'test',
      EUDIPLO_CLIENT_SECRET: 'test',
      EUDI_INVITE_SECRET: 'test-secret-do-not-use-in-production',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  logs.set(port, log);
  s.stdout.on('data', (d) => log.push(d.toString()));
  s.stderr.on('data', (d) => log.push(d.toString()));
  return s;
}

async function waitForServer(base, port) {
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server ${base} did not start:\n${(logs.get(port) || []).join('')}`);
}

for (const p of [VERIFIER_PORT, GATED_PORT, OPEN_PORT]) await assertPortFree(p);

await new Promise((r) => verifier.listen(VERIFIER_PORT, r));
const gatedSrv = startServer(GATED_PORT, {
  EUDI_HOST_ALLOWLIST: 'Mustermann,Erika; Schmidt,Hans-Peter',
  EUDI_BRAND_NAME: 'Test Authority',
  EUDI_TRUST_LIST_IDS: 'pid-issuers',
  // Both formats, so SD-JWT claims and credential_sets reach the strict verifier too.
  EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt',
});
const openSrv = startServer(OPEN_PORT, {});
const sockets = [];

try {
  await waitForServer(GATED, GATED_PORT);
  await waitForServer(OPEN, OPEN_PORT);

  console.log('\nThe sign-in announces itself');
  const capsGated = await (await fetch(`${GATED}/capabilities`)).json();
  const capsOpen = await (await fetch(`${OPEN}/capabilities`)).json();
  check('the gated instance reports hostLogin=true', capsGated.hostLogin === true, `hostLogin=${capsGated.hostLogin}`);
  check('the open instance reports hostLogin=false', capsOpen.hostLogin === false, `hostLogin=${capsOpen.hostLogin}`);

  console.log('\nThe wallet is asked for BOTH names (otherwise the gate can never match)');
  const r1 = room();
  const host1 = participant(GATED_PORT, { roomId: r1, clientId: 'c-host-1' });
  sockets.push(host1);
  const auth1 = await host1.wait('auth');
  const asked1 = requestedClaims(offerIdOf(auth1.uri));
  check('family name requested', asked1.has('family_name'), [...asked1].join(','));
  check('given name requested', asked1.has('given_name'), [...asked1].join(','));
  // EUDIPLO 7+ only takes a trust list as an object; a URL string registers and then fails
  // every verification with a bare 400.
  const ta1 = configs.get(offers.get(offerIdOf(auth1.uri))?.requestId)?.credentials?.[0]?.trusted_authorities;
  check('every verifier config passes EUDIPLO 8 DCQL validation', configRejections.length === 0, JSON.stringify(configRejections));
  check('the trust list goes out as { trustListId }',
    JSON.stringify(ta1) === JSON.stringify([{ type: 'etsi_tl', values: [{ trustListId: 'pid-issuers' }] }]),
    JSON.stringify(ta1));

  console.log('\nA listed name signs in — and that is all the first presentation does');
  const p1 = await present(offerIdOf(auth1.uri), { given_name: 'Erika', family_name: 'Mustermann' });
  check('webhook accepted', p1.status === 200, `status=${p1.status}`);
  const adm1 = await host1.wait('host-admitted');
  check('the host is told they are signed in, with a token for the tab', typeof adm1.session === 'string' && adm1.session.length > 20, JSON.stringify(adm1));
  const payload1 = Buffer.from(String(adm1.session).split('.')[0] || '', 'base64url').toString('utf8');
  check('the token names nobody', !/Mustermann|Erika/i.test(payload1) && !/Mustermann|Erika/i.test(adm1.session), payload1);
  const st1 = await host1.wait('status', (m) => m.self?.admitted === true);
  check('signed in, but not yet identified for a call', st1.self.verified !== true, `verified=${st1.self.verified}`);
  const callAuth1 = await nextAuth(host1, auth1);
  check('a fresh offer follows at once, for the call', !!callAuth1 && offerIdOf(callAuth1.uri) !== offerIdOf(auth1.uri));
  const asked1b = requestedClaims(offerIdOf(callAuth1.uri));
  check('the call offer asks for what the room shows the guest (here the family name), not for the sign-in\'s names', asked1b.has('family_name') && !asked1b.has('given_name'), [...asked1b].join(','));
  host1.send({ type: 'set-config', mode: 'chat', requestedAttrs: ['family_name'], disclosedAttrs: ['given_name', 'family_name'] });
  const st1c = await host1.wait('status', (m) => m.mode === 'chat');
  check('signed in, the host may arrange the call before presenting for it', st1c.mode === 'chat');
  const authAfterConfig = [...host1.seen].reverse().find((m) => m.type === 'auth');
  await present(offerIdOf(authAfterConfig.uri), { given_name: 'Erika', family_name: 'Mustermann' });
  const st1b = await host1.wait('status', (m) => m.self?.verified === true);
  check('the second presentation identifies the host for the call', st1b.self.verified === true && st1b.self.admitted === true);
  check('no rejection', !host1.find('host-denied'));

  console.log('\nSigned in for the tab: a new page needs no second sign-in');
  const r1b = room();
  const host1b = participant(GATED_PORT, { roomId: r1b, clientId: 'c-host-1b', hostSession: adm1.session });
  sockets.push(host1b);
  const st1d = await host1b.wait('status', (m) => m.self?.admitted === true, 4000).catch(() => null);
  check('the tab\'s sign-in admits the host at once', !!st1d, JSON.stringify([...host1b.seen].reverse().find((m) => m.type === 'status')?.self));
  check('without another sign-in presentation', !host1b.find('host-admitted'));
  check('but not identified for the call', st1d?.self?.verified !== true);
  const auth1d = await host1b.wait('auth');
  await present(offerIdOf(auth1d.uri), { given_name: 'Erika', family_name: 'Mustermann' });
  check('one presentation for the call is enough', !!(await host1b.wait('status', (m) => m.self?.verified === true).catch(() => null)));
  check('and it is not taken for a sign-in', !host1b.find('host-admitted'));

  console.log('\nSigned in, a host may stay anonymous in the call');
  const rA = room();
  const hostA = participant(GATED_PORT, { roomId: rA, clientId: 'c-host-anon', hostSession: adm1.session });
  sockets.push(hostA);
  await hostA.wait('status', (m) => m.self?.admitted === true);
  hostA.send({ type: 'set-config', mode: 'video', requestedAttrs: ['family_name'], disclosedAttrs: [] });
  const stA = await hostA.wait('status', (m) => m.self?.verified === true && Array.isArray(m.disclosedAttrs) && m.disclosedAttrs.length === 0).catch(() => null);
  check('anonymous: ready for the call without a second presentation', !!stA, JSON.stringify([...hostA.seen].reverse().find((m) => m.type === 'status')?.self));
  check('and not counted as having presented', stA?.self?.presented !== true);
  const guestA = participant(GATED_PORT, { roomId: rA, clientId: 'c-guest-anon' });
  sockets.push(guestA);
  const authGA = await guestA.wait('auth');
  await present(offerIdOf(authGA.uri), { given_name: 'Wilhelmine', family_name: 'Unbekannt' });
  await guestA.wait('status', (m) => m.self?.verified === true);
  guestA.send({ type: 'confirm' }); hostA.send({ type: 'confirm' });
  check('the call with an anonymous, signed-in host goes through', !!(await hostA.wait('ready', () => true, 6000).catch(() => null)));

  console.log('\nA signed-in host who shows names in the call is checked again');
  const rB = room();
  const hostB = participant(GATED_PORT, { roomId: rB, clientId: 'c-host-names', hostSession: adm1.session });
  sockets.push(hostB);
  await hostB.wait('status', (m) => m.self?.admitted === true);
  hostB.send({ type: 'set-config', mode: 'video', requestedAttrs: ['family_name'], disclosedAttrs: ['given_name', 'family_name'] });
  await new Promise((r) => setTimeout(r, 400));
  const authB = [...hostB.seen].reverse().find((m) => m.type === 'auth');
  await present(offerIdOf(authB.uri), { given_name: 'Mallory', family_name: 'Unbekannt' });
  check('someone else\'s names in the call are refused', !!(await hostB.wait('host-denied').catch(() => null)));
  const rC = room();
  const hostC = participant(GATED_PORT, { roomId: rC, clientId: 'c-host-family', hostSession: adm1.session });
  sockets.push(hostC);
  await hostC.wait('status', (m) => m.self?.admitted === true);
  const authC = await hostC.wait('auth');
  await present(offerIdOf(authC.uri), { family_name: 'Mustermann' });
  const stC = await hostC.wait('status', (m) => m.self?.verified === true).catch(() => null);
  check('showing only the family name needs no second check against the list', !!stC && !hostC.find('host-denied'));

  console.log('\nA forged or foreign token admits nobody');
  const forged = adm1.session.slice(0, -2) + (adm1.session.endsWith('AA') ? 'BB' : 'AA');
  for (const [name, tok] of [['a changed signature', forged], ['a token of another shape', 'eyJ2IjoxfQ'], ['a long string', 'x'.repeat(2000)]]) {
    const h = participant(GATED_PORT, { roomId: room(), clientId: `c-forge-${name.length}`, hostSession: tok });
    sockets.push(h);
    await h.wait('auth');
    await new Promise((r) => setTimeout(r, 200));
    check(`${name}: not admitted`, !h.seen.some((m) => m.type === 'status' && m.self?.admitted === true));
  }
  const onOpen = participant(OPEN_PORT, { roomId: room(), clientId: 'c-open-token', hostSession: adm1.session });
  sockets.push(onOpen);
  await onOpen.wait('auth');
  check('the token of one instance means nothing on another', !onOpen.find('host-admitted'));

  console.log('\nThe given name stays requested even after setup');
  // The bug sat exactly here: set-config passed the client's list on instead of the enforced
  // one. That is why ONLY the family name is deliberately selected here.
  const r2 = room();
  const host2 = participant(GATED_PORT, { roomId: r2, clientId: 'c-host-2' });
  sockets.push(host2);
  await host2.wait('auth');
  host2.send({ type: 'set-config', mode: 'video', requestedAttrs: ['family_name'], disclosedAttrs: ['family_name'] });
  const auth2 = await host2.wait('auth', (m) => offerIdOf(m.uri) !== offerIdOf(host2.find('auth').uri) || true, 6000);
  await new Promise((r) => setTimeout(r, 400));
  const lastAuth = [...host2.seen].reverse().find((m) => m.type === 'auth');
  const asked2 = requestedClaims(offerIdOf(lastAuth.uri));
  check('given name requested despite choosing "family name only"', asked2.has('given_name'), [...asked2].join(','));
  const st2 = await host2.wait('status', (m) => Array.isArray(m.disclosedAttrs));
  check('the room keeps what the call will show — the sign-in asks for both names regardless', JSON.stringify(st2.disclosedAttrs) === '["family_name"]', JSON.stringify(st2.disclosedAttrs));

  console.log('\nChoosing anonymity does NOT lift the gate');
  const r3 = room();
  const host3 = participant(GATED_PORT, { roomId: r3, clientId: 'c-host-3' });
  sockets.push(host3);
  await host3.wait('auth');
  host3.send({ type: 'set-config', mode: 'video', requestedAttrs: [], disclosedAttrs: [] });
  await new Promise((r) => setTimeout(r, 600));
  const st3 = [...host3.seen].reverse().find((m) => m.type === 'status');
  check('the host does NOT count as verified without a wallet', st3?.self?.verified !== true, `verified=${st3?.self?.verified}`);

  console.log('\nwantAuth on a rejoin does not lower the host gate (OSS-S01)');
  const r3b = room();
  const host3b = participant(GATED_PORT, { roomId: r3b, clientId: 'c-host-3b' });
  sockets.push(host3b);
  await host3b.wait('auth');
  host3b.send({ type: 'set-config', mode: 'video', requestedAttrs: [], disclosedAttrs: [] });
  await new Promise((r) => setTimeout(r, 400));
  host3b.close();
  await new Promise((r) => setTimeout(r, 400));
  const host3c = participant(GATED_PORT, { roomId: r3b, clientId: 'c-host-3b', wantAuth: true });
  sockets.push(host3c);
  await host3c.wait('joined');
  await new Promise((r) => setTimeout(r, 600));
  check('the rejoining host is not marked verified without a wallet', !host3c.seen.some((m) => m.type === 'status' && m.self?.verified === true));
  check('the rejoining host is asked for a wallet presentation', !!host3c.find('auth'));

  console.log('\nAn unlisted name is rejected');
  const r4 = room();
  const host4 = participant(GATED_PORT, { roomId: r4, clientId: 'c-host-4' });
  sockets.push(host4);
  const auth4 = await host4.wait('auth');
  await present(offerIdOf(auth4.uri), { given_name: 'Erika', family_name: 'Meier' });
  await host4.wait('host-denied');
  check('the rejection reaches the host', !!host4.find('host-denied'));
  const status4 = await (await fetch(`${GATED}/status/${r4}`)).json().catch(() => null);
  check('the room stays without a host', !(status4?.peers || []).includes('caller'), JSON.stringify(status4));

  console.log('\nRight given name, wrong family name is not a match');
  const r5 = room();
  const host5 = participant(GATED_PORT, { roomId: r5, clientId: 'c-host-5' });
  sockets.push(host5);
  const auth5 = await host5.wait('auth');
  await present(offerIdOf(auth5.uri), { given_name: 'Hans-Peter', family_name: 'Mustermann' });
  await host5.wait('host-denied');
  check('a cross of two listed people is rejected', !!host5.find('host-denied'));

  console.log('\nThe guest is never checked against the list');
  const r6 = room();
  const host6 = participant(GATED_PORT, { roomId: r6, clientId: 'c-host-6' });
  sockets.push(host6);
  const auth6 = await host6.wait('auth');
  host6.send({ type: 'set-config', mode: 'video', requestedAttrs: ['family_name'], disclosedAttrs: ['family_name'] });
  await new Promise((r) => setTimeout(r, 400));
  await signInAndPresent(host6, { given_name: 'Erika', family_name: 'Mustermann' });
  const guest6 = participant(GATED_PORT, { roomId: r6, clientId: 'c-guest-6' });
  sockets.push(guest6);
  const authGuest = await guest6.wait('auth');
  await present(offerIdOf(authGuest.uri), { given_name: 'Wilhelmine', family_name: 'Unbekannt' });
  const stGuest = await guest6.wait('status', (m) => m.self?.verified === true);
  check('a guest with an unlisted name gets through', stGuest.self.verified === true);
  check('the guest is not rejected', !guest6.find('host-denied'));

  console.log('\nNo call on a gated instance without an admitted host');
  // Two people who followed a link into an empty ad-hoc room are both guests (arrival
  // 'invited'). Nobody holds the host seat, so nobody ever met the gate — the instance must not
  // put them through to each other, nor show either of them the other's verified name.
  const r8 = room();
  const g8a = participant(GATED_PORT, { roomId: r8, clientId: 'c-guest-8a', arrival: 'invited' });
  const g8b = participant(GATED_PORT, { roomId: r8, clientId: 'c-guest-8b', arrival: 'invited' });
  sockets.push(g8a, g8b);
  check('both arrive as guests', (await g8a.wait('joined')).role === 'callee' && (await g8b.wait('joined')).role === 'callee');
  for (const [g, who] of [[g8a, { given_name: 'Wilhelmine', family_name: 'Unbekannt' }], [g8b, { given_name: 'Mallory', family_name: 'Unbekannt' }]]) {
    const a8 = await g.wait('auth');
    await present(offerIdOf(a8.uri), who);
    await g.wait('status', (m) => m.self?.verified === true);
  }
  g8a.send({ type: 'confirm' }); g8b.send({ type: 'confirm' });
  await new Promise((r) => setTimeout(r, 600));
  check('two guests are not connected', !g8a.find('ready') && !g8b.find('ready'));
  check("neither sees the other's name", !g8a.seen.some((m) => m.type === 'status' && m.peers?.some((x) => x.name)));

  // A host who has not passed the gate cannot arrange the room either (open group room, other
  // attributes) for guests to meet in.
  const r9 = room();
  const host9 = participant(GATED_PORT, { roomId: r9, clientId: 'c-host-9' });
  sockets.push(host9);
  await host9.wait('auth');
  const before9 = await host9.wait('status');
  host9.send({ type: 'set-config', mode: 'chat', requestedAttrs: ['family_name'], disclosedAttrs: ['given_name', 'family_name'], openRoom: true });
  await new Promise((r) => setTimeout(r, 400));
  const after9 = [...host9.seen].reverse().find((m) => m.type === 'status');
  check('a host who has not signed in cannot change the arrangement', after9?.mode === before9.mode && after9?.openRoom === before9.openRoom, `${before9.mode} -> ${after9?.mode}`);

  console.log('\nA guest seat does not become the host seat (same browser, other invitation)');
  // A scheduled call whose guest presents nothing: the guest counts as verified at once. The same
  // browser then returns with the HOST link. Resuming that seat as the host would skip the gate,
  // which only runs when a host's presentation arrives.
  const at = Date.now();
  const minted = await (await fetch(`${GATED}/invite`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'video', requestedAttrs: [], disclosedAttrs: ['given_name', 'family_name'], start: new Date(at + 5 * 60_000).toISOString(), end: new Date(at + 35 * 60_000).toISOString() }),
  })).json();
  check('a scheduled pair was issued', !!minted?.hostToken && !!minted?.guestToken, JSON.stringify(minted));
  const asGuest = participant(GATED_PORT, { roomId: minted.room, clientId: 'c-switch', inv: minted.guestToken });
  sockets.push(asGuest);
  await asGuest.wait('status', (m) => m.self?.verified === true);
  check('as the guest it has nothing to present', true);
  asGuest.close();
  await new Promise((r) => setTimeout(r, 300));
  const asHost = participant(GATED_PORT, { roomId: minted.room, clientId: 'c-switch', inv: minted.hostToken });
  sockets.push(asHost);
  const joinedAsHost = await asHost.wait('joined');
  check('the host invitation gives the host role', joinedAsHost.role === 'caller', JSON.stringify(joinedAsHost));
  check('a fresh seat, not the guest seat resumed', joinedAsHost.resumed === false, JSON.stringify(joinedAsHost));
  const authSwitch = await asHost.wait('auth').catch(() => null);
  check('the host is asked for a wallet presentation', !!authSwitch);
  check("the guest's verification is not carried over", !asHost.seen.some((m) => m.type === 'status' && m.self?.verified === true));
  if (authSwitch) {
    await present(offerIdOf(authSwitch.uri), { given_name: 'Mallory', family_name: 'Unbekannt' });
    check('the host gate runs and refuses an unlisted name', !!(await asHost.wait('host-denied').catch(() => null)));
  }

  console.log('\nThe rejection is in the record — without the name');
  const gatedLog = (logs.get(GATED_PORT) || []).join('');
  const auditLines = gatedLog.split('\n').filter((z) => z.includes('[audit]'));
  check('the host-denied event is recorded', auditLines.some((z) => z.includes('host-denied')));
  check('the sign-in is recorded as host-admitted', auditLines.some((z) => z.includes('host-admitted')));
  const names = ['Meier', 'Mustermann', 'Erika', 'Hans-Peter', 'Wilhelmine', 'Unbekannt', 'Mallory'];
  const leaked = names.filter((n) => auditLines.some((z) => z.includes(n)));
  check('no name in the verification record', leaked.length === 0, `found: ${leaked.join(',')}`);
  const leakedLog = names.filter((n) => gatedLog.includes(n));
  check('no name anywhere in the server log', leakedLog.length === 0, `found: ${leakedLog.join(',')}`);

  console.log('\nThe open instance notices none of this');
  const r7 = room();
  const host7 = participant(OPEN_PORT, { roomId: r7, clientId: 'c-host-7' });
  sockets.push(host7);
  const auth7 = await host7.wait('auth');
  const asked7 = requestedClaims(offerIdOf(auth7.uri));
  check('no given name is enforced', !asked7.has('given_name'), [...asked7].join(','));
  await present(offerIdOf(auth7.uri), { given_name: 'Wilhelmine', family_name: 'Unbekannt' });
  const st7 = await host7.wait('status', (m) => m.self?.verified === true);
  check('any host gets through', st7.self.verified === true);
  check('no rejection', !host7.find('host-denied'));

  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
} catch (e) {
  failures++;
  console.error('\nAborted:', e?.message || e);
  console.error((logs.get(GATED_PORT) || []).join('').slice(-3000));
} finally {
  for (const s of sockets) { try { s.close(); } catch {} }
  // Kill the GROUP (negative PID), not just the npx wrapper — otherwise the server survives.
  for (const s of [gatedSrv, openSrv]) { try { process.kill(-s.pid, 'SIGKILL'); } catch { try { s.kill('SIGKILL'); } catch {} } }
  verifier.close();
  setTimeout(() => process.exit(failures ? 1 : 0), 300);
}
