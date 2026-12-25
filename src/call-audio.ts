// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Functions that hear the call — a module's subtitles, for example (ports `CallAudioFunction`).
 *
 * A call is encrypted between the participants; the server relays signalling and hears nothing.
 * This is the one exception, and it exists only with the agreement of everybody in the call:
 *
 *   anybody / host   starts a function                                        audio-start
 *   everybody else   sees who asks and what happens with what is said,        audio-state (asking)
 *                    agrees or not                                            audio-consent
 *   all agreed       every page sends its own microphone as binary frames     audio-state (running)
 *   somebody joins   paused at once until they agreed                         audio-state (paused)
 *   anybody          ends it, or takes the agreement back                     audio-stop / -withdraw
 *
 * The server decides, not the page: `accept()` looks at the agreements for every single frame, so
 * a page that sends anyway — an old one, a modified one, one that has not heard yet that somebody
 * joined — gets nothing through. A page that cannot send audio did not agree either.
 *
 * Everybody agrees to the same words: a page sends the `version` of the text it showed, and a start
 * or an agreement to another version is refused. If the text changed while people were still
 * answering, nothing begins: the module would open with settings nobody agreed to.
 *
 * The state is in memory and holds no audio. The log names the function, the number of
 * participants and the duration, never a name or a word that was said.
 */
import { createHash } from 'node:crypto';
import type { Participant, Room } from './rooms';
import type { CallAudioFunction, CallAudioSink, CallAudioSpeaker } from './core/ports';

/** No answer is not an agreement: a question nobody answers goes away by itself. */
const ASK_TTL_MS = 2 * 60_000;
/** After a refusal the same function cannot be proposed again right away. */
const COOLDOWN_MS = 20_000;
/** Audio one page may send: speech is 32 KB/s; twice that, with ten seconds in reserve. */
const BYTES_PER_S = 64_000;
const BURST_BYTES = 640_000;
const MAX_FRAME = 64 * 1024;
const LANGUAGE = /^[a-z]{2,3}$/;
const MAX_CONSENT = 600;
/** Finished runs per call that can still be taken back. Beyond that nothing new that keeps something
 *  is started: forgetting one would take that right away. */
const MAX_PAST = 50;

/** What a person reads before they agree, as it goes to the page — /capabilities and `audio-state`.
 *  Runs the module's code: it can throw. */
export function describe(fn: CallAudioFunction) {
  // Never cut: what is missing at the end would be agreed to unread.
  const whole = (v: unknown, n: number) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > n) throw new Error(`a label or consent text is empty or longer than ${n} characters`);
    return s;
  };
  const more = (typeof fn.translations === 'function' ? fn.translations() : fn.translations) ?? {};
  const read = {
    label: whole(fn.label, 40),
    text: whole(typeof fn.consent === 'function' ? fn.consent() : fn.consent, MAX_CONSENT),
    i18n: Object.fromEntries(Object.entries(more).filter(([l, v]) => LANGUAGE.test(l) && v?.label && v?.consent)
      .map(([l, v]) => [l, { label: whole(v.label, 40), text: whole(v.consent, MAX_CONSENT) }])),
    keeps: fn.keeps,
  };
  return {
    ...read,
    /** Stands for exactly these words, in every language. */
    version: createHash('sha256').update(JSON.stringify(read)).digest('hex').slice(0, 16),
    languages: [...(fn.captionLanguages?.() ?? [])].filter((l) => LANGUAGE.test(l)),
    startBy: (typeof fn.startBy === 'function' ? fn.startBy() : fn.startBy) ?? ('host' as const),
    atTop: (typeof fn.atTop === 'function' ? fn.atTop() : fn.atTop) === true,
  };
}

/** The same for a list. A module whose text cannot be read offers nothing — and takes nobody else's
 *  offer with it. */
export function describeAll(functions: Map<string, CallAudioFunction>): Array<{ key: string } & ReturnType<typeof describe>> {
  return [...functions].flatMap(([key, fn]) => {
    try { return [{ key, ...describe(fn) }]; }
    catch (e: any) { console.warn(`[call-audio] ${key} left out:`, e?.message || e); return []; }
  });
}

export type EndReason = 'declined' | 'changed' | 'timeout' | 'stopped' | 'withdrawn' | 'ended' | 'failed';

/** What this file needs from the server. */
export interface CallAudioDeps {
  /** The functions on offer right now, by key (`<module>/<function>`). */
  functions(): Map<string, CallAudioFunction>;
  /** Who is in the call: connected to at least one of the others. Whoever is connected hears and is
   *  heard, whatever else changed about them — so they count until they have left. */
  inCall(room: Room): Participant[];
  /** Connected on paper only: somebody else took over this seat and has not been let in yet, or
   *  everybody has to agree to the call again. */
  atGate(p: Participant): boolean;
  send(p: Participant, msg: unknown): void;
  displayName(p: Participant): string;
  hasWallet(p: Participant): boolean;
  log(room: Room, line: string): void;
}

interface Agreement { id: string; name: string; at: number }
interface Run {
  /** For the page: which run a withdrawal it repeats was meant for. */
  id: number;
  key: string;
  fn: CallAudioFunction;
  room: Room;
  /** As it was when it was started: everybody agrees to the same words. */
  told: ReturnType<typeof describe>;
  by: Participant;
  agreed: Map<Participant, Agreement>;
  /** Everybody who ever agreed — for the module, also after they left. */
  speakers: Map<string, CallAudioSpeaker>;
  sink?: CallAudioSink;
  opening: boolean;
  /** Taken back while it was still opening: what to do once the module can be told. */
  later?: () => void;
  startedAt: number;
  /** Why it is over; unset while it is not. */
  over?: EndReason;
  askTimer?: NodeJS.Timeout;
  seq: number;
}

const FAILED = 'failed';
/** A newcomer who does not agree ends it; what was said before, with everybody's agreement, stays. */
const forModule = (reason: EndReason) => (reason === 'declined' || reason === 'timeout' || reason === 'changed' ? 'stopped' : reason);

export function createCallAudio(deps: CallAudioDeps) {
  const runs = new Map<Room, Map<string, Run>>();
  let ids = 0;
  const capable = new WeakSet<Participant>();
  const language = new WeakMap<Participant, string>();
  const budget = new WeakMap<Participant, { bytes: number; at: number }>();
  const refused = new WeakMap<Room, Map<string, number>>();
  /** The caption languages the module knows of. */
  const known = new WeakMap<Run, string>();
  const lastState = new WeakMap<Participant, string>();
  /** What a participant was given to open, kept while they are in the room (a reloaded page). */
  const given = new WeakMap<Participant, Map<string, { run: Run; link: object }>>();
  /** Runs that are over but left something behind: whoever agreed can still take that back, until
   *  the call ends. */
  const past = new WeakMap<Room, Set<Run>>();

  const runsOf = (room: Room) => [...(runs.get(room)?.values() ?? [])];
  const pastOf = (room: Room, p: Participant) => [...(past.get(room) ?? [])].filter((r) => r.agreed.has(p));
  const waiting = (r: Run) => deps.inCall(r.room).filter((p) => !r.agreed.has(p));
  const isOpen = (r: Run) => !r.over && !!r.sink && deps.inCall(r.room).length > 1 && waiting(r).length === 0;
  const phase = (r: Run) => (isOpen(r) ? 'running' : r.sink ? 'paused' : r.opening ? 'starting' : 'asking');
  /** Somebody not let in yet is told nothing about what runs in there. */
  const outside = (room: Room, p: Participant) => deps.atGate(p) && !runsOf(room).some((r) => r.agreed.has(p));

  function stateFor(room: Room, p: Participant): unknown {
    return {
      type: 'audio-state',
      runs: runsOf(room).map((r) => ({
        key: r.key, id: r.id, ...r.told, state: phase(r),
        by: r.by.peerId, agreed: r.agreed.has(p), waiting: waiting(r).map((x) => x.peerId),
      })),
      language: language.get(p) ?? '',
      links: [...(given.get(p)?.values() ?? [])].map((g) => g.link),
      past: [...new Map(pastOf(room, p).map((r) => [r.key, { key: r.key, label: r.told.label, i18n: r.told.i18n,
        ids: pastOf(room, p).filter((x) => x.key === r.key).map((x) => x.id) }])).values()],
    };
  }

  /** Tell everybody in the call how things stand — only those for whom something changed. */
  function publish(room: Room, force?: Participant): void {
    for (const p of deps.inCall(room)) {
      if (p !== force && outside(room, p)) continue;
      const msg = stateFor(room, p);
      const text = JSON.stringify(msg);
      if (p !== force && (lastState.get(p) === text
        // Nothing has ever been started here: nothing to say.
        || (!lastState.has(p) && !runs.get(room)?.size))) continue;
      lastState.set(p, text);
      deps.send(p, msg);
    }
  }

  /** `earlier`: finished runs of the same function that are taken back together with this one. */
  function end(r: Run, reason: EndReason, by?: Participant, earlier: Run[] = []): void {
    if (r.over) return;
    r.over = reason;
    clearTimeout(r.askTimer);
    const all = runs.get(r.room);
    all?.delete(r.key);
    if (all && !all.size) runs.delete(r.room);
    if (reason === 'declined') {
      const m = refused.get(r.room) ?? new Map<string, number>();
      m.set(r.key, Date.now() + COOLDOWN_MS);
      refused.set(r.room, m);
    }
    const ran = !!r.sink;
    const told = [...new Set([...deps.inCall(r.room).filter((p) => !outside(r.room, p)), ...r.agreed.keys()])];
    deps.log(r.room, `${r.key} over: ${reason}${ran ? ` after ${Math.round((Date.now() - r.startedAt) / 1000)} s` : ''}`);
    if (reason === 'withdrawn') { erase([r, ...earlier], told, ran || earlier.length > 0, by); publish(r.room); return; }
    if (r.sink) close(r);
    // Also while it is still opening: `open` closes it with the reason, whichever it is by then.
    if (r.told.keeps && (ran || r.opening) && deps.inCall(r.room).length > 1) past.set(r.room, (past.get(r.room) ?? new Set()).add(r));
    // `changed` has been said: they are asked again.
    if (reason !== 'changed') for (const p of told) sayEnded(p, r, reason, ran, by);
    publish(r.room);
  }
  function sayEnded(p: Participant, r: Run, reason: EndReason, ran: boolean, by?: Participant): void {
    deps.send(p, { type: 'audio-ended', key: r.key, label: r.told.label, i18n: r.told.i18n, keeps: r.told.keeps, reason, ran, by: by?.peerId });
  }
  function close(r: Run): void {
    const failed = (e: any) => console.warn(`[call-audio] ${r.key}: close failed:`, e?.message || e);
    try { Promise.resolve(r.sink!.close(forModule(r.over!))).catch(failed); } catch (e) { failed(e); }
  }
  /**
   * Somebody took their agreement back: the module deletes, and only then everybody is told that it
   * is gone. Each run is asked, whatever became of the others. If one could not be deleted, they are
   * told that, and whoever agreed can try again.
   */
  function erase(list: Run[], told: Participant[], ran: boolean, by?: Participant): void {
    const { room, key } = list[0]!;
    const failed: Run[] = [];
    const wrong = (r: Run) => (e: any) => {
      failed.push(r);
      console.error(`[call-audio] ${key}: NOT deleted after a withdrawal:`, e?.message || e);
    };
    const ask = (r: Run): unknown => { try { return r.sink?.close('withdrawn'); } catch (e) { wrong(r)(e); return undefined; } };
    const waits: Array<Promise<unknown>> = [];
    for (const r of list) {
      const answer: any = r.opening ? new Promise((ok) => { r.later = () => ok(ask(r)); }) : ask(r);
      if (typeof answer?.then === 'function') waits.push(Promise.resolve(answer).catch(wrong(r)));
    }
    const done = () => {
      for (const r of list) if (!failed.includes(r)) takeBack(r);
      if (failed.length && deps.inCall(room).length > 1) for (const r of failed) past.set(room, (past.get(room) ?? new Set()).add(r));
      for (const p of told) {
        if (failed.length) deps.send(p, { type: 'audio-error', code: 'not-deleted', key });
        else sayEnded(p, list[0]!, 'withdrawn', ran, by);
      }
      publish(room);
    };
    if (waits.length) void Promise.all(waits).then(done); else done();
  }
  /** The addresses this run gave out lead nowhere any more. */
  function takeBack(r: Run): void {
    for (const p of r.room.participants) if (given.get(p)?.get(r.key)?.run === r) given.get(p)!.delete(r.key);
  }

  function languagesOf(r: Run): string[] {
    const offered = r.told.languages;
    const wanted = deps.inCall(r.room).map((p) => language.get(p) ?? '').filter((l) => offered.includes(l));
    return [...new Set(wanted)].slice(0, r.fn.maxCaptionLanguages ?? 5);
  }

  async function open(r: Run): Promise<void> {
    // Read once more: from here on the module works with its settings of this moment.
    let now: string | undefined;
    try { now = describe(r.fn).version; } catch { /* no text any more */ }
    if (now !== r.told.version) {
      for (const p of deps.inCall(r.room)) if (!outside(r.room, p)) deps.send(p, { type: 'audio-error', code: 'changed', key: r.key });
      end(r, 'changed');
      return;
    }
    r.opening = true;
    clearTimeout(r.askTimer);
    r.startedAt = Date.now();
    // Opening can take a moment. Until then the module sees those who agreed at its beginning, and
    // hears right after about whoever came or went meanwhile.
    const first = new Map(r.speakers);
    known.set(r, languagesOf(r).join());
    const listeners = () => (r.over ? [] : deps.inCall(r.room).filter((p) => r.agreed.has(p)));
    const speakerPeer = (id: string) => [...r.agreed].find(([, a]) => a.id === id)?.[0].peerId;
    try {
      const sink = await r.fn.open({
        speakers: () => [...(r.sink ? r.speakers : first).values()],
        languages: () => languagesOf(r),
        caption: ({ speaker, line, text }) => {
          const from = speakerPeer(speaker);
          if (from) for (const p of listeners()) deps.send(p, { type: 'caption', key: r.key, from, line, text: String(text).slice(0, 2000) });
        },
        translation: ({ speaker, line, texts }) => {
          const from = speakerPeer(speaker);
          if (!from) return;
          for (const p of listeners()) {
            const l = language.get(p);
            if (l && typeof texts[l] === 'string') deps.send(p, { type: 'caption', key: r.key, from, line, language: l, translation: texts[l].slice(0, 2000) });
          }
        },
        link: (speaker, l) => {
          if (r.over === 'withdrawn') return;
          const p = [...r.agreed].find(([, a]) => a.id === speaker)?.[0];
          if (!p || !/^\/[A-Za-z0-9._~/-]*$/.test(l.path) || l.path.startsWith('//') || l.path.includes('..') || !/^[\w.-]{1,200}$/.test(l.key)) return;
          const m = given.get(p) ?? new Map<string, { run: Run; link: object }>();
          m.set(r.key, { run: r, link: { key: r.key, label: String(l.label).slice(0, 60),
            i18n: Object.fromEntries(Object.entries(l.translations ?? {}).filter(([k]) => LANGUAGE.test(k)).map(([k, v]) => [k, String(v).slice(0, 60)])),
            path: `${l.path}#${l.key}` } });
          given.set(p, m);
          publish(r.room);
        },
        fail: () => end(r, FAILED),
      });
      r.opening = false;
      r.sink = sink;
      if (r.over) { if (r.later) r.later(); else close(r); return; }
      deps.log(r.room, `${r.key} started, ${r.agreed.size} participants`);
      for (const [id, x] of r.speakers) if (!first.has(id)) joined(r, x);
      const here = new Set([...r.agreed.values()].map((a) => a.id));
      for (const id of r.speakers.keys()) if (!here.has(id)) left(r, id);
      notifyLanguages(r);
      publish(r.room);
    } catch (e: any) {
      r.opening = false;
      past.get(r.room)?.delete(r);
      console.warn(`[call-audio] ${r.key} could not start:`, e?.message || e);
      // Taken back meanwhile, and there is nothing: that is what was asked for.
      if (r.later) r.later(); else if (r.over) publish(r.room); else end(r, FAILED);
    }
  }

  function joined(r: Run, s: CallAudioSpeaker): void {
    try { r.sink?.joined?.(s); } catch (e: any) { console.warn(`[call-audio] ${r.key}: joined failed:`, e?.message || e); }
  }
  function left(r: Run, id: string): void {
    try { r.sink?.left?.(id); } catch (e: any) { console.warn(`[call-audio] ${r.key}: left failed:`, e?.message || e); }
  }

  /** Everybody agreed? Then begin, or go on. */
  function advance(r: Run): void {
    if (r.over) return;
    const open_ = waiting(r);
    if (open_.length) {
      if (!r.askTimer) {
        r.askTimer = setTimeout(() => { r.askTimer = undefined; if (waiting(r).length) end(r, 'timeout'); }, ASK_TTL_MS);
        r.askTimer.unref?.();
      }
      return;
    }
    clearTimeout(r.askTimer);
    r.askTimer = undefined;
    if (!r.sink && !r.opening) void open(r);
  }

  function agree(r: Run, p: Participant, name: unknown): void {
    const own = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    const known_ = deps.displayName(p);
    // Emptied on purpose: then no name, not the one from the wallet behind their back.
    const a: Agreement = { id: `s${++r.seq}`, name: r.told.keeps && typeof name === 'string' ? own : known_, at: Date.now() };
    // A name somebody typed is not one a wallet vouched for.
    const vouched = deps.hasWallet(p) && !!a.name && a.name.toLocaleLowerCase('de') === known_.toLocaleLowerCase('de');
    const s: CallAudioSpeaker = { id: a.id, role: p.role === 'caller' ? 'host' : 'guest', name: a.name, wallet: vouched, agreedAt: a.at };
    r.agreed.set(p, a);
    r.speakers.set(a.id, s);
    joined(r, s);
  }

  const api = {
    /** The page said in its `join` that it can send its microphone. */
    setCapable(p: Participant, yes: boolean): void { if (yes) capable.add(p); else capable.delete(p); },

    /**
     * Something in the room may have changed: somebody joined, left, or lost their place. Called
     * wherever the server tells the room its state; does nothing when no function was started.
     */
    sync(room: Room): void {
      const here = deps.inCall(room);
      if (here.length < 2) past.delete(room);
      for (const r of runsOf(room)) {
        for (const [p, a] of [...r.agreed]) {
          if (here.includes(p)) continue;
          r.agreed.delete(p);
          left(r, a.id);
        }
        // Over with the call — or with the host, where only the host may start it.
        if (here.length < 2 || (r.told.startBy === 'host' && !here.some((p) => p.role === 'caller'))) { end(r, 'ended'); continue; }
        const old = here.find((p) => !capable.has(p));
        if (old) { end(r, 'stopped', old); continue; }
        advance(r);
        if (!r.over) notifyLanguages(r);
      }
      publish(room);
    },

    /** This participant's page (re)entered the call: it needs to know, whatever it knew before. */
    resend(room: Room, p: Participant): void {
      // A page that can send audio is told in any case: it may still show something that ended while
      // it was away — also when this server started anew meanwhile and knows nothing of it.
      if (room.mode !== 'video' && room.mode !== 'audio') return;
      if (capable.has(p) || lastState.has(p) || runs.get(room)?.size) publish(room, p);
    },

    /** Someone else sits on this seat now: what the person before agreed to does not count. */
    vacate(room: Room, p: Participant): void {
      language.delete(p); given.delete(p); capable.delete(p); lastState.delete(p);
      for (const r of past.get(room) ?? []) r.agreed.delete(p);
      for (const r of runsOf(room)) {
        const a = r.agreed.get(p);
        if (!a) continue;
        r.agreed.delete(p);
        left(r, a.id);
      }
    },

    message(room: Room, p: Participant, msg: any): void {
      const here = deps.inCall(room);
      if (!here.includes(p) || (room.mode !== 'video' && room.mode !== 'audio')) return;
      const key = typeof msg.key === 'string' ? msg.key : '';
      const out = deps.atGate(p);
      if (msg.type === 'audio-language') {
        if (out) return;
        const l = typeof msg.language === 'string' && LANGUAGE.test(msg.language) ? msg.language : '';
        if (l) {
          // Somebody else's language must not be pushed out by one more: say so instead.
          const full = runsOf(room).some((r) => r.told.languages.includes(l) && !languagesOf(r).includes(l)
            && new Set(here.filter((x) => x !== p).map((x) => language.get(x)).filter(Boolean)).size >= (r.fn.maxCaptionLanguages ?? 5));
          if (full) { deps.send(p, { type: 'audio-error', code: 'too-many-languages' }); publish(room, p); return; }
        }
        language.set(p, l);
        for (const r of runsOf(room)) notifyLanguages(r);
        publish(room, p);
        return;
      }
      const r = runs.get(room)?.get(key);
      if (msg.type === 'audio-start') {
        if (r || out) return;
        const fn = deps.functions().get(key);
        const told = fn && describeAll(new Map([[key, fn]]))[0];
        if (!fn || !told || (told.startBy === 'host' && p.role !== 'caller')) { deps.send(p, { type: 'audio-error', code: 'unavailable', key }); return; }
        if (msg.version !== told.version) { deps.send(p, { type: 'audio-error', code: 'changed', key }); return; }
        if ((refused.get(room)?.get(key) ?? 0) > Date.now()) { deps.send(p, { type: 'audio-error', code: 'declined-before', key }); return; }
        if (told.keeps && (past.get(room)?.size ?? 0) >= MAX_PAST) { deps.send(p, { type: 'audio-error', code: 'unavailable', key }); return; }
        const old = here.filter((x) => !capable.has(x));
        if (old.length) { deps.send(p, { type: 'audio-error', code: 'not-supported', key, peers: old.map((x) => x.peerId) }); return; }
        const run: Run = {
          id: ++ids, key, fn, room, told, by: p, agreed: new Map(), speakers: new Map(),
          opening: false, startedAt: 0, seq: 0,
        };
        const all = runs.get(room) ?? new Map<string, Run>();
        all.set(key, run);
        runs.set(room, all);
        deps.log(room, `${key} proposed`);
        // Whoever starts it has read the same text and agreed with that press.
        agree(run, p, msg.name);
        advance(run);
        publish(room);
        return;
      }
      // A page repeats these until it is answered, and names the runs it meant: not one begun since.
      const meant = (x: Run) => !Array.isArray(msg.ids) || msg.ids.includes(x.id);
      if (msg.type === 'audio-withdraw') {
        // Only what somebody agreed to can be taken back — by them, and also when it was stopped before.
        const earlier = pastOf(room, p).filter((x) => x.key === key && meant(x));
        for (const x of earlier) {
          past.get(room)!.delete(x);
          x.over = 'withdrawn';
          deps.log(room, `${key} withdrawn after its end`);
        }
        if (r?.agreed.has(p) && meant(r)) end(r, 'withdrawn', p, earlier);
        else if (earlier.length) { erase(earlier, here.filter((q) => !outside(room, q)), true, p); publish(room); }
        // Nothing to take back: a page that thinks so has missed something.
        else if (!out) publish(room, p);
        return;
      }
      if (!r || (out && !r.agreed.has(p))) return;
      if (msg.type === 'audio-consent') {
        if (r.agreed.has(p)) {
          // Changed their mind: a "no" always counts.
          if (msg.ok === false) end(r, 'stopped', p);
          return;
        }
        if (msg.ok !== true) { end(r, 'declined', p); return; }
        // The question on that screen was for an earlier run with other words: ask again.
        if (msg.version !== r.told.version) { deps.send(p, { type: 'audio-error', code: 'changed', key }); publish(room, p); return; }
        agree(r, p, msg.name);
        advance(r);
        publish(room);
      } else if (msg.type === 'audio-stop') {
        // Before it began, whoever proposed it takes the proposal back.
        if (meant(r)) end(r, 'stopped', p); else publish(room, p);
      }
    },

    /** One frame of a page's microphone. True when somebody was allowed to hear it. */
    accept(room: Room, p: Participant, pcm: Buffer, now = Date.now()): boolean {
      if (!pcm.length || pcm.length % 2 || pcm.length > MAX_FRAME) return false;
      if (!deps.inCall(room).includes(p)) return false;
      const open_ = runsOf(room).filter((r) => isOpen(r) && r.agreed.has(p));
      if (!open_.length) return false;
      const b = budget.get(p) ?? { bytes: BURST_BYTES, at: now };
      b.bytes = Math.min(BURST_BYTES, b.bytes + ((now - b.at) / 1000) * BYTES_PER_S);
      b.at = now;
      budget.set(p, b);
      if (b.bytes < pcm.length) return false;
      b.bytes -= pcm.length;
      for (const r of open_) {
        try { r.sink!.audio(r.agreed.get(p)!.id, pcm, now - r.startedAt); }
        catch (e: any) { console.warn(`[call-audio] ${r.key}: audio failed:`, e?.message || e); end(r, FAILED); }
      }
      return true;
    },

    /** For the test and the health of long runs. */
    count: () => [...runs.values()].reduce((n, m) => n + m.size, 0),
  };

  function notifyLanguages(r: Run): void {
    if (!r.sink) return;
    const l = languagesOf(r);
    const text = l.join();
    if ((known.get(r) ?? '') === text) return;
    known.set(r, text);
    try { r.sink.onLanguages?.(l); } catch (e: any) { console.warn(`[call-audio] ${r.key}: onLanguages failed:`, e?.message || e); }
  }
  return api;
}
