// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Functions that hear the call (src/call-audio.ts, ports `CallAudioFunction`) — with a throwaway
 * module and participants over the real signalling.
 *
 * What must hold:
 *   - Not a single frame reaches the module before EVERYBODY in the call has agreed.
 *   - Somebody joins: it pauses at once and goes on only when they agreed too; a refusal ends it.
 *   - Anybody can stop it. Withdrawing tells the module to delete.
 *   - A page that cannot send audio did not agree: the function does not start.
 *   - Captions go to the people in the call, a translation only to whoever chose that language.
 *   - The log names nobody and quotes nothing.
 *
 * Usage: npm run test:call-audio
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const PORT = 3996;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'whosit-call-audio-'));
let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── The module: it records what the core calls, and answers audio with a caption ────────────
const modDir = join(work, 'demo-ear');
mkdirSync(modDir);
writeFileSync(join(modDir, 'package.json'), JSON.stringify({
  name: 'demo-ear', version: '0.0.1', main: 'index.js',
  whosit: { id: 'demo-ear', coreApi: '^1', features: [{ id: 'demo-ear', title: 'Demo' }], clientAliases: ['ear'] },
}));
writeFileSync(join(modDir, 'index.js'), `
const runs = [];
let session, ready = false, stuck = 0, words = 'Was gesagt wird, geht an die Demo.', slow = 0, moody = false, top = false;
function fn(id, extra) {
  return { id, label: id === 'notes' ? 'Mitschrift' : 'Untertitel', consent: () => { if (id === 'moody' && moody) throw new Error('no text'); return words; }, keeps: false, ...extra,
    async open(s) {
      session = s;
      const run = { id, bytes: {}, joined: [], left: [], languages: [s.languages()], closed: null, speakers: s.speakers(), lastAt: 0 };
      runs.push(run);
      if (slow) await new Promise((r) => setTimeout(r, slow));
      run.speakersThen = s.speakers().map((x) => x.name);
      let line = 0;
      if (id === 'notes') for (const x of s.speakers()) s.link(x.id, { label: 'Mitschrift', path: '/ear/view', key: 'key-' + x.id });
      return {
        audio(who, pcm, at) {
          run.bytes[who] = (run.bytes[who] || 0) + pcm.length; run.lastAt = at;
          if (id === 'captions') { line++; s.caption({ speaker: who, line, text: 'GEHEIMER SATZ ' + line }); s.translation({ speaker: who, line, texts: { en: 'secret', uk: 'taemnytsia' } }); }
        },
        joined(x) { run.joined.push(x.name); if (id === 'notes') s.link(x.id, { label: 'Mitschrift', path: '/ear/view', key: 'key-' + x.id }); },
        left(x) { run.left.push(x); },
        onLanguages(l) { run.languages.push(l); },
        close(reason) {
          run.closed = reason; (run.closes ||= []).push(reason);
          if (reason === 'withdrawn' && stuck) { const how = stuck; stuck = 0; if (how === 1) throw new Error('disk'); return new Promise((_, no) => setTimeout(() => no(new Error('disk')), 50)); }
        },
      };
    } };
}
module.exports.register = () => ({
  callAudio: [
    fn('captions', { startBy: 'anyone', captionLanguages: () => ['en', 'uk', 'fr'], maxCaptionLanguages: 2, atTop: () => top }),
    // Offered once its routes are set up, where it reads its settings: that must not wait for a visitor.
    fn('notes', { keeps: true, available: () => ready }),
    { ...fn('broken'), open() { throw new Error('no service'); } },
    { ...fn('off'), available: () => false },
    { id: 'nameless', keeps: false, open() {} },
    fn('moody'),
  ],
  routes(r) {
    ready = true;
    r.get('/runs', (_q, res) => res.json(runs));
    r.get('/set', (q, res) => { if (q.query.words) words = q.query.words; slow = Number(q.query.slow || 0); moody = q.query.moody === '1'; top = q.query.top === '1'; stuck = Number(q.query.stuck || 0); res.json({}); });
    r.get('/fail', (_q, res) => { session.fail(); res.json({}); });
  },
});
`);

const log = [];
const app = spawn('npx', ['tsx', 'src/server.ts'], {
  cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env, PORT: String(PORT), PUBLIC_URL: `http://127.0.0.1:${PORT}`, EUDI_VERIFIER: 'none',
    EUDI_EDITION: 'community', EUDI_PRO_MODULE: '', EUDI_MODULES: modDir, EUDI_FEATURES_OFF: '', EUDI_PROMO_ALL_PRO: '', EUDI_DATA_DIR: work,
  },
});
app.stdout.on('data', (d) => log.push(d.toString()));
app.stderr.on('data', (d) => log.push(d.toString()));
const A = `http://127.0.0.1:${PORT}`;
const get = async (p) => (await fetch(`${A}${p}`)).json();
const runs = () => get('/ear/runs');
const clients = [];
let offers = [];

function participant(roomId, { callAudio = true, clientId = randomUUID() } = {}) {
  const seen = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const p = {
    ws, seen, clientId,
    /** Like the page: starting and agreeing name the version of the text that was on screen. */
    send(o) {
      const shown = o.type === 'audio-start' ? offers.find((f) => f.key === o.key)?.version
        : o.type === 'audio-consent' ? p.last('audio-state')?.runs.find((x) => x.key === o.key)?.version : undefined;
      ws.send(JSON.stringify({ ...(shown ? { version: shown } : {}), ...o }));
    },
    speak: (n = 1, size = 3200) => { for (let i = 0; i < n; i++) ws.send(Buffer.alloc(size, 1)); },
    last: (type, pred = () => true) => [...seen].reverse().find((m) => m.type === type && pred(m)),
    count: (type) => seen.filter((m) => m.type === type).length,
    async wait(type, pred = () => true, ms = 6000) {
      for (let t = Date.now(); Date.now() - t < ms; await sleep(15)) { const hit = p.last(type, pred); if (hit) return hit; }
      throw new Error(`timed out waiting for: ${type}; last: ${JSON.stringify(p.last(type))}`);
    },
    /** The LATEST state satisfies this. */
    async state(pred, ms = 6000) {
      for (let t = Date.now(); Date.now() - t < ms; await sleep(15)) { const s = p.last('audio-state'); if (s && pred(s)) return s; }
      throw new Error(`state never came; last: ${JSON.stringify(p.last('audio-state'))}`);
    },
  };
  ws.on('message', (raw) => { try { seen.push(JSON.parse(raw.toString())); } catch {} });
  ws.on('open', () => p.send({ type: 'join', roomId, clientId, ...(callAudio ? { callAudio: true } : {}) }));
  clients.push(p);
  return p;
}
async function call({ group = false, guestCan = true, mode = 'audio' } = {}) {
  const roomId = randomUUID();
  const host = participant(roomId);
  await host.wait('status');
  host.send({ type: 'set-config', mode, requestedAttrs: [], disclosedAttrs: [], ...(group ? { openRoom: true } : {}) });
  await sleep(100);
  const guest = participant(roomId, { callAudio: guestCan });
  await guest.wait('status');
  host.send({ type: 'confirm' });
  guest.send({ type: 'confirm' });
  await host.wait('ready'); await guest.wait('ready');
  return { roomId, host, guest };
}
const CAP = 'demo-ear/captions', NOTES = 'demo-ear/notes';
const is = (key, state) => (s) => s.runs.some((r) => r.key === key && r.state === state);

try {
  for (let t = Date.now(); ; ) {
    try { if ((await fetch(`${A}/health`)).ok) break; } catch {}
    if (Date.now() - t > 30000) throw new Error(log.join(''));
    await sleep(250);
  }
  const offered = offers = (await get('/capabilities')).callAudio;
  check('/capabilities names the functions with their text and who may start them',
    offered.map((f) => f.key).join() === `${CAP},${NOTES},demo-ear/broken,demo-ear/moody` && offered[0].startBy === 'anyone' && offered[1].startBy === 'host' && offered[1].keeps === true && !!offered[0].text, JSON.stringify(offered));

  console.log('\nNothing is heard before everybody agreed');
  const { host, guest, roomId } = await call();
  host.speak(3);
  guest.send({ type: 'audio-start', key: NOTES });
  check('a guest cannot start what only the host may start', (await guest.wait('audio-error')).code === 'unavailable');
  host.send({ type: 'audio-start', key: NOTES, name: '  Hanna\n Host ' });
  const asked = await guest.state(is(NOTES, 'asking'));
  check('the guest is asked: what it is and what happens with what is said', asked.runs[0].label === 'Mitschrift' && /geht an die Demo/.test(asked.runs[0].text) && asked.runs[0].agreed === false && asked.runs[0].keeps === true, JSON.stringify(asked));
  host.speak(3); guest.speak(3);
  await sleep(150);
  check('the module was not even opened', (await runs()).length === 0);
  guest.send({ type: 'audio-consent', key: NOTES, ok: true, name: 'Gustav Gast' });
  await host.state(is(NOTES, 'running')); await guest.state(is(NOTES, 'running'));
  host.speak(2); guest.speak(1);
  await sleep(150);
  let run = (await runs())[0];
  check('both are heard, each as their own speaker', JSON.stringify(run.bytes) === '{"s1":6400,"s2":3200}', JSON.stringify(run.bytes));
  check('the module knows who agreed, under the name they gave, and when', run.speakers[0].name === 'Hanna Host' && run.speakers[0].role === 'host' && run.speakers[1].name === 'Gustav Gast' && run.speakers[1].wallet === false && run.speakers[1].agreedAt > 0, JSON.stringify(run.speakers));
  check('each gets their own address, the key in the fragment', host.last('audio-state').links[0]?.path === '/ear/view#key-s1' && guest.last('audio-state').links[0]?.path === '/ear/view#key-s2', JSON.stringify(host.last('audio-state')));
  host.ws.send(Buffer.alloc(3201)); host.ws.send(Buffer.alloc(70 * 1024));
  await sleep(100);
  check('odd and oversized frames are dropped', (await runs())[0].bytes.s1 === 6400);
  host.speak(60, 32000);
  await sleep(300);
  const flood = (await runs())[0].bytes.s1;
  check('a flood is cut off', flood < 800_000, flood);

  console.log('\nTwo at once, languages, captions');
  guest.send({ type: 'audio-start', key: CAP });
  await host.state(is(CAP, 'asking'));
  check('a guest may start captions; the other function goes on meanwhile', is(NOTES, 'running')(host.last('audio-state')));
  host.send({ type: 'audio-consent', key: CAP, ok: true });
  await guest.state(is(CAP, 'running'));
  guest.send({ type: 'audio-language', language: 'en' });
  await guest.state((s) => s.language === 'en');
  guest.speak(1);
  await guest.wait('caption', (m) => m.translation === 'secret');
  check('captions reach both', (await host.wait('caption')).text.startsWith('GEHEIMER SATZ') && !!guest.last('caption', (m) => m.text));
  check('a translation only whoever chose the language', !host.last('caption', (m) => m.translation) && !guest.last('caption', (m) => m.language === 'uk'));
  check('the module learned the language', JSON.stringify((await runs())[1].languages) === '[[],["en"]]', JSON.stringify((await runs())[1].languages));
  guest.send({ type: 'audio-language', language: '../x' });
  await guest.state((s) => s.language === '');

  console.log('\nStopped, withdrawn');
  guest.send({ type: 'audio-stop', key: CAP });
  check('anybody can stop it; everybody hears who', (await host.wait('audio-ended', (m) => m.key === CAP)).reason === 'stopped' && host.last('audio-ended').by === guest.last('joined').peerId);
  check('the module too', (await runs())[1].closed === 'stopped');
  guest.send({ type: 'audio-withdraw', key: NOTES });
  await host.wait('audio-ended', (m) => m.key === NOTES && m.reason === 'withdrawn');
  check('withdrawn: the module must delete', (await runs())[0].closed === 'withdrawn');
  await host.state((s) => s.links.length === 0);
  check('and the address is gone', guest.last('audio-state').links.length === 0);
  const before = JSON.stringify((await runs()).map((r) => r.bytes));
  host.speak(3); await sleep(150);
  check('nothing is heard afterwards', JSON.stringify((await runs()).map((r) => r.bytes)) === before);

  console.log('\nDeclined, broken, failed');
  host.send({ type: 'audio-start', key: NOTES });
  await guest.state(is(NOTES, 'asking'));
  guest.send({ type: 'audio-consent', key: NOTES, ok: false });
  check('a refusal ends it', (await host.wait('audio-ended', (m) => m.reason === 'declined')).ran === false);
  host.send({ type: 'audio-start', key: NOTES });
  check('and it cannot be asked again right away', (await host.wait('audio-error', (m) => m.code === 'declined-before')).key === NOTES);
  host.send({ type: 'audio-start', key: 'demo-ear/broken' });
  await guest.state(is('demo-ear/broken', 'asking'));
  guest.send({ type: 'audio-consent', key: 'demo-ear/broken', ok: true });
  check('a module that cannot start: everybody is told', !!(await guest.wait('audio-ended', (m) => m.key === 'demo-ear/broken' && m.reason === 'failed')));
  host.send({ type: 'audio-start', key: CAP });
  await guest.state(is(CAP, 'asking'));
  guest.send({ type: 'audio-consent', key: CAP, ok: true });
  await host.state(is(CAP, 'running'));
  await get('/ear/fail');
  check('it fails on the way: everybody is told', !!(await guest.wait('audio-ended', (m) => m.key === CAP && m.reason === 'failed')));

  console.log('\nReload and hang up');
  host.send({ type: 'audio-start', key: CAP });
  await guest.state(is(CAP, 'asking'));
  guest.send({ type: 'audio-consent', key: CAP, ok: true });
  await host.state(is(CAP, 'running'));
  guest.ws.close();
  await sleep(100);
  const again = participant(roomId, { clientId: guest.clientId });
  const st = await again.state(is(CAP, 'running'));
  check('the same page back: still agreed, and it knows', st.runs[0].agreed === true);
  again.speak(1); await sleep(150);
  check('and is heard again as the same speaker', (await runs()).at(-1).bytes.s2 === 3200, JSON.stringify((await runs()).at(-1)));
  again.send({ type: 'hangup' });
  await sleep(200);
  check('the call ends: so does the function', (await runs()).at(-1).closed === 'ended');

  console.log('\nA third person joins');
  const g = await call({ group: true });
  g.host.send({ type: 'audio-start', key: NOTES });
  await g.guest.state(is(NOTES, 'asking'));
  g.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await g.host.state(is(NOTES, 'running'));
  g.host.speak(1); await sleep(100);
  const third = participant(g.roomId);
  await third.wait('status');
  third.send({ type: 'confirm' });
  const paused = await g.host.state(is(NOTES, 'paused'));
  check('it pauses at once, waiting for them alone', paused.runs[0].waiting.length === 1 && paused.runs[0].waiting[0] === third.last('joined').peerId, JSON.stringify(paused));
  g.host.speak(5); g.guest.speak(5); third.speak(5); await sleep(150);
  check('nobody is heard meanwhile', JSON.stringify((await runs()).at(-1).bytes) === '{"s1":3200}', JSON.stringify((await runs()).at(-1).bytes));
  third.send({ type: 'audio-consent', key: NOTES, ok: true, name: 'Dritte' });
  await g.host.state(is(NOTES, 'running'));
  third.speak(1); await sleep(100);
  check('agreed: it goes on, with them', (await runs()).at(-1).joined.join() === 'Dritte' && (await runs()).at(-1).bytes.s3 === 3200);
  third.send({ type: 'hangup' }); await sleep(200);
  check('they leave: it goes on without them', (await runs()).at(-1).left.join() === 's3' && (await runs()).at(-1).closed === null);
  const fourth = participant(g.roomId);
  await fourth.wait('status'); fourth.send({ type: 'confirm' });
  await fourth.state(is(NOTES, 'paused'));
  fourth.send({ type: 'audio-consent', key: NOTES, ok: false });
  await g.host.wait('audio-ended', (m) => m.reason === 'declined' && m.ran === true);
  check('a newcomer who refuses ends it; what was agreed before stays', (await runs()).at(-1).closed === 'stopped' && g.host.last('audio-state').links.length === 1);
  g.guest.send({ type: 'audio-start', key: CAP });
  await g.host.state(is(CAP, 'asking'));
  g.host.send({ type: 'audio-consent', key: CAP, ok: true }); fourth.send({ type: 'audio-consent', key: CAP, ok: true });
  await g.guest.state(is(CAP, 'running'));
  g.guest.send({ type: 'audio-language', language: 'en' }); g.host.send({ type: 'audio-language', language: 'uk' });
  await sleep(150);
  fourth.send({ type: 'audio-language', language: 'fr' });
  check('one language too many: said, and nobody loses theirs', (await fourth.wait('audio-error')).code === 'too-many-languages' && JSON.stringify((await runs()).at(-1).languages.at(-1).sort()) === '["en","uk"]');

  console.log('\nWhat was agreed, by whom, and taking it back');
  const ended = (p, reason, n = 1) => p.wait('audio-ended', (m) => m.key === NOTES && m.reason === reason && p.count('audio-ended') >= n);
  const w = await call();
  await get('/ear/set?moody=1');
  check('a module whose text cannot be read is left out; the rest is still offered', (await get('/capabilities')).callAudio?.map((f) => f.key).join() === `${CAP},${NOTES},demo-ear/broken`);
  w.host.send({ type: 'audio-start', key: 'demo-ear/moody' });
  check('and cannot be started', (await w.host.wait('audio-error')).code === 'unavailable');
  await get('/ear/set?words=Neuer%20Text.');
  w.host.send({ type: 'audio-start', key: NOTES });
  check('the text changed since the page read it: refused, not started', (await w.host.wait('audio-error', (m) => m.code === 'changed')).key === NOTES && !w.guest.last('audio-state', (m) => m.runs.length));
  offers = (await get('/capabilities')).callAudio;
  w.host.send({ type: 'audio-start', key: NOTES });
  await w.guest.state(is(NOTES, 'asking'));
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: true, version: 'another' });
  check('an agreement to other words does not count', (await w.guest.wait('audio-error')).code === 'changed' && w.host.last('audio-state').runs[0].state === 'asking');
  w.guest.send({ type: 'audio-withdraw', key: NOTES }); await sleep(100);
  check('whoever has not agreed has nothing to take back', w.host.count('audio-ended') === 0);
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await w.host.state(is(NOTES, 'running'));
  w.host.send({ type: 'audio-stop', key: NOTES });
  await ended(w.guest, 'stopped');
  const kept = await w.guest.state((s) => s.runs.length === 0);
  check('stopped: what is left can be opened and still be taken back', kept.past[0]?.key === NOTES && kept.links.length === 1, JSON.stringify(kept));
  w.guest.send({ type: 'audio-withdraw', key: NOTES });
  await ended(w.host, 'withdrawn');
  check('taken back after the stop: the module must delete after all', (await runs()).at(-1).closes.join() === 'stopped,withdrawn', JSON.stringify((await runs()).at(-1).closes));
  const clean = await w.host.state((s) => s.past.length === 0);
  check('and the address is gone for everybody', clean.links.length === 0);

  const [plain] = offers;
  await get('/ear/set?top=1');
  const [shown] = (await get('/capabilities')).callAudio;
  check('a function can ask to stand at the top of the call; that does not change what was agreed to', plain.atTop === false && shown.atTop === true && shown.version === plain.version, JSON.stringify([plain, shown]));
  await get('/ear/set?top=0');

  console.log('\nThe text and the deletion are taken at their word');
  await get(`/ear/set?words=${'x'.repeat(601)}`);
  check('a text too long to be shown whole: not offered', (await get('/capabilities')).callAudio?.length === 0);
  await get('/ear/set?words=%20');
  check('nor an empty one', (await get('/capabilities')).callAudio?.length === 0);
  await get('/ear/set?words=Neuer%20Text.');
  offers = (await get('/capabilities')).callAudio;
  const opened = (await runs()).length;
  w.host.send({ type: 'audio-start', key: NOTES });
  await w.guest.state(is(NOTES, 'asking'));
  await get('/ear/set?words=Ganz%20anderer%20Text.');
  const errors = w.host.count('audio-error');
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await w.guest.wait('audio-error', (m) => m.code === 'changed' && w.host.count('audio-error') > errors);
  await w.host.state((s) => s.runs.length === 0);
  check('the text changed while they were answering: nothing begins, both are told', (await runs()).length === opened && w.host.last('audio-error').code === 'changed');
  offers = (await get('/capabilities')).callAudio;
  for (const how of [1, 2]) {
    w.host.send({ type: 'audio-start', key: NOTES, name: '' });
    await w.guest.state(is(NOTES, 'asking'));
    w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
    await w.host.state(is(NOTES, 'running'));
    await get(`/ear/set?stuck=${how}`);
    const n0 = w.host.count('audio-ended'), e0 = w.guest.count('audio-error');
    w.guest.send({ type: 'audio-withdraw', key: NOTES });
    await w.guest.wait('audio-error', (m) => m.code === 'not-deleted' && w.guest.count('audio-error') > e0);
    const s = await w.guest.state((x) => x.past.length === 1);
    check(`the module could not delete (${how === 1 ? 'at once' : 'later'}): nobody is told it did, and it is over`, w.host.count('audio-ended') === n0 && s.runs.length === 0);
    w.guest.send({ type: 'audio-withdraw', key: NOTES });
    await ended(w.host, 'withdrawn', n0 + 1);
    check('a second try deletes', (await runs()).at(-1).closes.join() === 'withdrawn,withdrawn' && (await w.guest.state((x) => x.past.length === 0)).links.length === 0);
  }
  const older = [];
  for (let i = 0; i < 2; i++) {
    const n = w.host.count('audio-ended');
    w.host.send({ type: 'audio-start', key: NOTES });
    await w.guest.state(is(NOTES, 'asking'));
    w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
    older.push((await w.guest.state(is(NOTES, 'running'))).runs[0].id);
    if (!i) { w.host.send({ type: 'audio-stop', key: NOTES }); await ended(w.host, 'stopped', n + 1); }
  }
  const at = (await runs()).length - 2, n3 = w.host.count('audio-ended');
  w.guest.send({ type: 'audio-stop', key: NOTES, ids: [older[0]] });
  w.guest.send({ type: 'audio-withdraw', key: NOTES, ids: [older[0]] });
  await ended(w.host, 'withdrawn', n3 + 1); await sleep(100);
  const left = (await runs()).slice(at).map((r) => (r.closes || []).join());
  check('a late stop or withdrawal reaches the run it was meant for, not a newer one', left.join('|') === 'stopped,withdrawn|' && w.host.last('audio-state').runs[0]?.id === older[1], left.join('|'));
  w.guest.send({ type: 'audio-withdraw', key: NOTES, ids: [older[1]] });
  await ended(w.host, 'withdrawn', n3 + 2);
  const twice = (await runs()).length;
  for (let i = 0; i < 2; i++) {
    const n = w.host.count('audio-ended');
    w.host.send({ type: 'audio-start', key: NOTES });
    await w.guest.state(is(NOTES, 'asking'));
    w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
    await w.host.state(is(NOTES, 'running'));
    if (!i) { w.host.send({ type: 'audio-stop', key: NOTES }); await ended(w.host, 'stopped', n + 1); }
  }
  await get('/ear/set?stuck=1');
  const n2 = w.host.count('audio-ended'), e2 = w.guest.count('audio-error');
  w.guest.send({ type: 'audio-withdraw', key: NOTES });
  await w.guest.wait('audio-error', (m) => m.code === 'not-deleted' && w.guest.count('audio-error') > e2);
  const both = (await runs()).slice(twice).map((r) => r.closes.join());
  check('two runs, one cannot be deleted: the other is, and nobody hears that all is gone', both.join(' ') === 'stopped,withdrawn withdrawn' && w.host.count('audio-ended') === n2 && w.guest.last('audio-state').past[0]?.ids.length === 1, both.join(' '));
  w.guest.send({ type: 'audio-withdraw', key: NOTES });
  await ended(w.host, 'withdrawn', n2 + 1);
  check('and the rest on the second try', (await w.guest.state((x) => x.past.length === 0)).links.length === 0);
  const s0 = w.guest.count('audio-state');
  w.guest.send({ type: 'audio-withdraw', key: NOTES }); await sleep(100);
  check('nothing left to take back: the page is told how things stand', w.guest.count('audio-state') === s0 + 1);
  w.host.send({ type: 'audio-start', key: NOTES });
  await w.guest.state(is(NOTES, 'asking'));
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await w.host.state(is(NOTES, 'running'));
  const n1 = w.host.count('audio-ended');
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: false });
  await ended(w.host, 'stopped', n1 + 1);
  check('a "no" after the "yes" ends it', (await runs()).at(-1).closed === 'stopped');
  for (let i = 0; i < 3000; i++) w.host.ws.send(Buffer.alloc(2));
  await sleep(200);
  check('a flood of tiny frames leaves the connection standing', w.host.ws.readyState === WebSocket.OPEN);

  console.log('\nWhile the module is still opening');
  await get('/ear/set?slow=600');
  w.host.send({ type: 'audio-start', key: NOTES });
  await w.guest.state(is(NOTES, 'asking'));
  w.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await w.host.state(is(NOTES, 'starting'));
  w.guest.send({ type: 'audio-withdraw', key: NOTES });
  await sleep(900);
  check('taken back meanwhile: the module is told so, and no address is given out', (await runs()).at(-1).closes.join() === 'withdrawn' && w.host.last('audio-state').links.length === 0, JSON.stringify((await runs()).at(-1)));
  const m = await call({ group: true });
  m.host.send({ type: 'audio-start', key: NOTES, name: 'Hanna' });
  await m.guest.state(is(NOTES, 'asking'));
  m.guest.send({ type: 'audio-consent', key: NOTES, ok: true, name: 'Gustav' });
  await m.host.state(is(NOTES, 'starting'));
  const late = participant(m.roomId);
  await late.wait('status'); late.send({ type: 'confirm' });
  await late.state(is(NOTES, 'starting'));
  late.send({ type: 'audio-consent', key: NOTES, ok: true, name: 'Dritte' });
  await sleep(50);
  m.guest.send({ type: 'hangup' });
  await m.host.state(is(NOTES, 'running'));
  let r1 = (await runs()).at(-1);
  check('who came and who left meanwhile is told right after', r1.speakersThen.join() === 'Hanna,Gustav' && r1.joined.join() === 'Dritte' && r1.left.join() === 's2', JSON.stringify(r1));
  await get('/ear/set');

  console.log('\nNobody gets around the pause');
  const n = await call({ group: true });
  n.host.send({ type: 'audio-start', key: NOTES });
  await n.guest.state(is(NOTES, 'asking'));
  n.guest.send({ type: 'audio-consent', key: NOTES, ok: true });
  await n.host.state(is(NOTES, 'running'));
  const sly = participant(n.roomId);
  await sly.wait('status'); sly.send({ type: 'confirm' });
  await n.host.state(is(NOTES, 'paused'));
  n.host.speak(2); await sleep(150);
  check('connected without agreeing: nothing is heard', !(await runs()).at(-1).bytes.s1, JSON.stringify((await runs()).at(-1).bytes));
  sly.send({ type: 'decline' });
  await n.host.state(is(NOTES, 'running'));
  check('declining the call is leaving it: the others drop the connection, then it goes on', n.host.last('hangup')?.from !== undefined && !n.host.last('declined') && n.host.last('status').peers.length === 1, JSON.stringify(n.host.last('status')?.peers.length));

  console.log('\nA page that was away');
  const b = await call();
  b.host.send({ type: 'audio-start', key: CAP });
  await b.guest.state(is(CAP, 'asking'));
  b.guest.send({ type: 'audio-consent', key: CAP, ok: true });
  await b.guest.state(is(CAP, 'running'));
  b.guest.ws.close(); await sleep(100);
  b.host.send({ type: 'audio-stop', key: CAP }); await sleep(100);
  const back = participant(b.roomId, { clientId: b.guest.clientId });
  await back.wait('ready');
  check('it is told that nothing runs any more', (await back.wait('audio-state')).runs.length === 0);

  console.log('\nWho cannot take part');
  const old = await call({ guestCan: false });
  old.host.send({ type: 'audio-start', key: CAP });
  const err = await old.host.wait('audio-error');
  check('a page that cannot send audio: it does not start, and says who', err.code === 'not-supported' && err.peers.length === 1);
  const chat = await call({ mode: 'chat' });
  chat.host.send({ type: 'audio-start', key: CAP }); await sleep(200);
  check('a chat has nothing to hear', !chat.guest.last('audio-state') && !chat.host.last('audio-state'));

  console.log('\nThe log');
  const text = log.join('');
  check('no name and no word in the log', !/Gustav|Hanna|Dritte|GEHEIM|secret/.test(text));
  check('but that it ran, how long and why it ended', /\[call-audio\] demo-ear\/notes over: withdrawn after \d+ s room=/.test(text));
  check('a function without a consent text is refused at the start', /callAudio partly or wholly ignored/.test(text));
} catch (e) {
  failures++;
  console.log(`  ✗ aborted — ${e.stack || e}`);
  console.log(log.join('').slice(-3000));
} finally {
  for (const c of clients) { try { c.ws.close(); } catch {} }
  try { process.kill(-app.pid); } catch {}
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
