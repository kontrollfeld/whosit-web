// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Scheduled calls for a module (port `InvitePort`, ModuleContext.invites) — with a throwaway
 * module written into a temp directory.
 *
 * What must hold:
 *   - A module gets the same two links POST /invite makes: host and guest, one fresh scheduled
 *     room, on the instance's public origin, with the core's time window.
 *   - The core's rules apply unchanged: a broken or too long time span is refused, with the reason
 *     as `code`; an attribute the WRP policy does not permit is dropped (and the module is told
 *     what is asked for) or, with EUDI_WRP_STRICT=on, refused and named.
 *   - Without an invite secret the port says so (`available()` false) and refuses.
 *   - The guest link really opens the room as the guest.
 *   - `revoke(room)` withdraws both links at once (reason `revoked`, before any time check), only
 *     for scheduled rooms, idempotently, and still after a restart; other appointments stay valid.
 *   - The log names the module, never the tokens.
 *
 * Usage: npm run test:module-invites
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const PORT = 3979;
const OFF_PORT = 3978;
const STRICT_PORT = 3977;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-module-invites-'));

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`);
  if (!ok) failures++;
}
const payload = (url) => {
  const tok = new URL(url).searchParams.get('inv');
  return JSON.parse(Buffer.from(tok.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
};

// ── A module that issues appointments ───────────────────────────────────────────────────────
const modDir = join(work, 'demo-termine');
mkdirSync(modDir);
writeFileSync(join(modDir, 'package.json'), JSON.stringify({
  name: 'demo-termine', version: '0.0.1', main: 'index.js',
  whosit: { id: 'demo-termine', coreApi: '^1', features: [{ id: 'demo-termine', title: 'Demo' }], clientAliases: ['termine'] },
}));
writeFileSync(join(modDir, 'index.js'), `
module.exports.register = () => ({
  routes(r, ctx) {
    r.get('/da', (req, res) => res.json({ port: !!ctx.invites, available: ctx.invites ? ctx.invites.available() : null }));
    r.post('/termin', (req, res) => {
      try { res.json(ctx.invites.issue({ ...req.body, origin: ctx.publicOrigin(req) })); }
      catch (e) { res.status(400).json({ code: e.code, rejected: e.rejected || null }); }
    });
    r.post('/absagen', (req, res) => {
      try { ctx.invites.revoke(req.body.room); res.json({ ok: true }); }
      catch (e) { res.status(400).json({ code: e.code }); }
    });
  },
});
`);

const logs = new Map();
function start(port, extra = {}) {
  // Kept across a restart of the same port, so the log checks see both runs.
  const log = logs.get(port) || [];
  logs.set(port, log);
  const proc = spawn('npx', ['tsx', 'src/server.ts'], {
    cwd: root, detached: true,
    env: {
      ...process.env,
      PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      EUDI_EDITION: 'community', EUDI_PRO_MODULE: '', EUDI_MODULES: modDir, EUDI_FEATURES_OFF: '', EUDI_PROMO_ALL_PRO: '',
      EUDI_DATA_DIR: join(work, `daten-${port}`), EUDI_AUDIT_FILE: join(work, `audit-${port}.jsonl`),
      EUDIPLO_BASE_URL: 'http://127.0.0.1:1',
      EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: '', EUDI_STAFF_SECRET: '',
      EUDI_INVITE_SECRET: 'test-module-invite-secret-not-for-production',
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => log.push(d.toString()));
  proc.stderr.on('data', (d) => log.push(d.toString()));
  return proc;
}
async function ready(port) {
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server on ${port} did not start:\n${(logs.get(port) || []).join('')}`);
}
const post = async (port, body, weg = 'termin') => {
  const r = await fetch(`http://127.0.0.1:${port}/termine/${weg}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
function join1({ roomId, inv, clientId }, port = PORT) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('timeout')); }, 8000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', roomId, clientId, inv, arrival: 'invited' })));
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (['joined', 'invite-invalid', 'room-full', 'error'].includes(m.type)) { clearTimeout(timer); ws.close(); resolve(m); }
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

const procs = [start(PORT), start(OFF_PORT, { EUDI_INVITE_SECRET: '' }), start(STRICT_PORT, { EUDI_WRP_STRICT: 'on' })];
try {
  await Promise.all([ready(PORT), ready(OFF_PORT), ready(STRICT_PORT)]);
  const now = Date.now();
  const soon = { start: new Date(now + 5 * 60_000).toISOString(), end: new Date(now + 35 * 60_000).toISOString() };

  console.log('\nThe port is there');
  const da = await (await fetch(`http://127.0.0.1:${PORT}/termine/da`)).json();
  check('a module gets `invites`', da.port === true, JSON.stringify(da));
  check('and it is available with an invite secret', da.available === true, JSON.stringify(da));

  console.log('\nIssuing an appointment');
  const ok = await post(PORT, { ...soon, mode: 'video', requestedAttrs: [], disclosedAttrs: [] });
  check('issued', ok.status === 200 && ok.json.hostUrl && ok.json.guestUrl, JSON.stringify(ok.json));
  const host = payload(ok.json.hostUrl);
  const guest = payload(ok.json.guestUrl);
  check('links on the instance origin', ok.json.guestUrl.startsWith(`http://127.0.0.1:${PORT}/?inv=`), ok.json.guestUrl);
  check('host link carries the host role, guest link the guest role', host.role === 'host' && guest.role === 'guest');
  check('one scheduled room for both', host.room === guest.room && guest.room === ok.json.room && ok.json.room.startsWith('p-'));
  check('opens 15 minutes before the start', Date.parse(ok.json.opensAt) === Math.floor(Date.parse(soon.start) / 1000) * 1000 - 15 * 60_000, ok.json.opensAt);
  check('stays valid two hours after the end', Date.parse(ok.json.expiresAt) === Math.floor(Date.parse(soon.end) / 1000) * 1000 + 2 * 3600_000, ok.json.expiresAt);

  const joined = await join1({ roomId: guest.room, inv: new URL(ok.json.guestUrl).searchParams.get('inv'), clientId: 'gast-aus-dem-kalender' });
  check('the guest link opens the room as the guest', joined.type === 'joined' && joined.role === 'callee', JSON.stringify(joined).slice(0, 200));

  console.log('\nThe core\'s rules');
  const bad = await post(PORT, { start: soon.end, end: soon.start });
  check('end before start is refused', bad.status === 400 && bad.json.code === 'invalid start/end', JSON.stringify(bad.json));
  const long = await post(PORT, { start: soon.start, end: new Date(now + 13 * 3600_000).toISOString() });
  check('longer than twelve hours is refused', long.json.code === 'duration too long', JSON.stringify(long.json));
  const far = await post(PORT, { start: new Date(now + 500 * 86400_000).toISOString(), end: new Date(now + 500 * 86400_000 + 1800_000).toISOString() });
  check('more than a good year ahead is refused', far.json.code === 'start out of range', JSON.stringify(far.json));
  const narrowed = await post(PORT, { ...soon, requestedAttrs: ['family_name', 'birth_date'] });
  check('an attribute the policy does not permit is dropped, and the module sees what is asked', narrowed.status === 200
    && JSON.stringify(narrowed.json.requestedAttrs) === '["family_name"]' && JSON.stringify(payload(narrowed.json.guestUrl).r) === '["family_name"]', JSON.stringify(narrowed.json.requestedAttrs));
  const pol = await post(STRICT_PORT, { ...soon, requestedAttrs: ['birth_date'] });
  check('with EUDI_WRP_STRICT=on it is refused, and named', pol.status === 400 && pol.json.code && (pol.json.rejected || []).includes('birth_date'), JSON.stringify(pol.json));

  console.log('\nWithdrawing an appointment');
  const later = { start: new Date(now + 3 * 86400_000).toISOString(), end: new Date(now + 3 * 86400_000 + 1800_000).toISOString() };
  const keep = await post(PORT, soon);
  var gone = await post(PORT, later);
  const tokOf = (url) => new URL(url).searchParams.get('inv');
  const abs = await post(PORT, { room: gone.json.room }, 'absagen');
  check('revoke() accepts a scheduled room', abs.status === 200, JSON.stringify(abs.json));
  const gastWeg = await join1({ roomId: gone.json.room, inv: tokOf(gone.json.guestUrl), clientId: 'gast-abgesagt' });
  check('the guest link is refused as revoked — not "too early", though the appointment is days away', gastWeg.type === 'invite-invalid' && gastWeg.reason === 'revoked', JSON.stringify(gastWeg));
  const hostWeg = await join1({ roomId: gone.json.room, inv: tokOf(gone.json.hostUrl), clientId: 'host-abgesagt' });
  check('so is the host link', hostWeg.type === 'invite-invalid' && hostWeg.reason === 'revoked', JSON.stringify(hostWeg));
  const anderer = await join1({ roomId: keep.json.room, inv: tokOf(keep.json.guestUrl), clientId: 'gast-bleibt' });
  check('another appointment is untouched', anderer.type === 'joined', JSON.stringify(anderer).slice(0, 200));
  check('withdrawing twice is fine', (await post(PORT, { room: gone.json.room }, 'absagen')).status === 200);
  const keinPlan = await post(PORT, { room: 'spontaner-raum-123' }, 'absagen');
  check('a room that is not a scheduled call is refused', keinPlan.status === 400 && keinPlan.json.code === 'not-planned', JSON.stringify(keinPlan.json));
  const datei = JSON.parse(readFileSync(join(work, `daten-${PORT}`, 'revoked-invites.json'), 'utf8'));
  check('kept in the data directory: room ids and an expiry, nothing else', Object.keys(datei).join() === 'rooms' && Object.keys(datei.rooms).join() === gone.json.room
    && datei.rooms[gone.json.room] > Date.now() / 1000 + 400 * 86400, JSON.stringify(datei));
  // A restart: the list is read back.
  process.kill(-procs[0].pid);
  await new Promise((r) => setTimeout(r, 800));
  procs[0] = start(PORT);
  await ready(PORT);
  const nachNeustart = await join1({ roomId: gone.json.room, inv: tokOf(gone.json.guestUrl), clientId: 'gast-nach-neustart' });
  check('still refused after a restart', nachNeustart.type === 'invite-invalid' && nachNeustart.reason === 'revoked', JSON.stringify(nachNeustart));

  console.log('\nWithout an invite secret');
  const off = await (await fetch(`http://127.0.0.1:${OFF_PORT}/termine/da`)).json();
  check('available() is false', off.port === true && off.available === false, JSON.stringify(off));
  const offIssue = await post(OFF_PORT, soon);
  check('issue() refuses with `unavailable`', offIssue.status === 400 && offIssue.json.code === 'unavailable', JSON.stringify(offIssue.json));

  console.log('\nThe log');
  const log = logs.get(PORT).join('');
  check('names the module', /\[invite\] geplant via=module:demo-termine /.test(log), log.split('\n').filter((l) => l.includes('[invite]')).join(' | '));
  check('names a withdrawal and its module, the room only as a hash', /\[invite\] zurückgezogen via=module:demo-termine room=/.test(log) && !log.includes(gone.json.room), log.split('\n').filter((l) => l.includes('zurückgezogen')).join(' | '));
  const tok = new URL(ok.json.guestUrl).searchParams.get('inv');
  check('never a token', !log.includes(tok.split('.')[1]) && !log.includes(new URL(ok.json.hostUrl).searchParams.get('inv').split('.')[1]));
} catch (e) {
  failures++;
  console.log(`  ✗ ${e.message}`);
} finally {
  for (const p of procs) { try { process.kill(-p.pid); } catch {} }
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
