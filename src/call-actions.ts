// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Actions in a call — a module's form, signature or delivery, run WITH a participant while the
 * call goes on (ports `ModuleAction`, `CallPort`).
 *
 *   host   "Aktionen" → picks an action and a choice for a guest            action-start
 *   guest  sees who asks, for what, and WHICH verified data the module       action-requested
 *          will take from this call; agrees or declines                      action-accept/-decline
 *   guest  gets the module's page in a panel over the call, with a           action-open
 *          one-time token in its address
 *   module exchanges the token for the guest's identity (redeem), once;
 *          reports done (done) — the host is told, the panel closes          action-done
 *
 * The identity the module gets is what the guest presented IN THIS CALL, narrowed to what the
 * chosen action needs, at the moment of the exchange, and only while the guest is still in the
 * room — read from the participant, never from the token. The token carries nothing; it is a
 * random handle, valid for one exchange and one "done", for at most RUN_TTL_MS.
 *
 * The guest's consent is the "Öffnen" in the core's own dialog, which names the data before the
 * module ever sees a byte of it — not a dialog of the module's that the core could not vouch for.
 *
 * What an action started may go on after its panel closed. For that a module can keep one line per
 * action above the picture (CallPort.status): host and guest see it, the others in the call do not.
 * It hangs on the two people, not on the run, and goes when either of them leaves.   action-statuses
 */
import { randomBytes } from 'crypto';
import type { Participant, Room } from './rooms';
import type { ActionStatus, CallIdentity } from './core/ports';

const RUN_TTL_MS = 30 * 60_000;
const MAX_RUNS = 1000;

export type RunState = 'requested' | 'open' | 'redeemed' | 'done';

export interface ActionRun {
  id: string;
  token: string;
  module: string;
  action: string;
  choice: string;
  /** Menu text of the action and the choice's label — shown to both, no personal data. */
  label: string;
  title: string;
  /** What the action may take from the call: choice attrs ∩ what the guest presented. */
  attrs: string[];
  path: string;
  room: Room;
  host: Participant;
  guest: Participant;
  state: RunState;
  expires: number;
}

const runs = new Map<string, ActionRun>();
const byToken = new Map<string, ActionRun>();

function drop(r: ActionRun): void {
  runs.delete(r.id);
  byToken.delete(r.token);
}

export function sweepRuns(now = Date.now()): ActionRun[] {
  const gone: ActionRun[] = [];
  for (const r of runs.values()) if (r.expires <= now) { drop(r); gone.push(r); }
  return gone;
}

export function createRun(init: Omit<ActionRun, 'id' | 'token' | 'state' | 'expires'>): ActionRun | null {
  sweepRuns();
  if (runs.size >= MAX_RUNS) return null;
  const r: ActionRun = {
    ...init,
    id: randomBytes(12).toString('base64url'),
    token: randomBytes(32).toString('base64url'),
    state: 'requested',
    expires: Date.now() + RUN_TTL_MS,
  };
  runs.set(r.id, r);
  byToken.set(r.token, r);
  return r;
}

export const runById = (id: unknown): ActionRun | undefined => (typeof id === 'string' ? runs.get(id) : undefined);

/** Open runs that involve this participant (as host or guest) — to end them when they leave. */
export function runsOf(p: Participant): ActionRun[] {
  return [...runs.values()].filter((r) => r.host === p || r.guest === p);
}

export function endRun(r: ActionRun): void { drop(r); }

/** The panel address for the guest: the module's page plus the token. */
export function panelPath(r: ActionRun): string {
  return `${r.path}${r.path.includes('?') ? '&' : '?'}ruf=${encodeURIComponent(r.token)}`;
}

/**
 * CallPort.redeem. `stillHere` answers whether the guest is still in the room (the room store
 * knows; this file does not).
 */
export function redeem(token: string, module: string, stillHere: (r: ActionRun) => boolean): CallIdentity | null {
  const r = typeof token === 'string' ? byToken.get(token) : undefined;
  if (!r || r.module !== module || r.state !== 'open' || r.expires <= Date.now()) return null;
  if (!stillHere(r) || !r.guest.verified) return null;
  r.state = 'redeemed';
  const all = r.guest.claims ?? {};
  const claims: Record<string, unknown> = {};
  for (const a of r.attrs) if (a in all && all[a] !== null && all[a] !== undefined) claims[a] = all[a];
  return { claims, attrs: [...r.attrs], at: new Date().toISOString(), action: r.action, choice: r.choice, room: r.room.id };
}

/** CallPort.done: returns the run so the caller can tell host and guest; null when unknown. */
export function finish(token: string, module: string): ActionRun | null {
  const r = typeof token === 'string' ? byToken.get(token) : undefined;
  if (!r || r.module !== module || (r.state !== 'open' && r.state !== 'redeemed')) return null;
  r.state = 'done';
  drop(r);
  return r;
}

// ---- the line above the picture (CallPort.status) ----
const MAX_LABEL = 40;
const MAX_TEXT = 80;
const MAX_LINK = 500;

interface StatusLine { id: string; host: Participant; guest: Participant; label: string; text: string; active: boolean; guestPath?: string; }
/** By run id. A line is here from the first `set` until it is cleared or one of the two leaves. */
const lines = new Map<string, StatusLine>();
const handles = new WeakMap<ActionRun, ActionStatus>();
/** How often a seat was given up. A seat can go to somebody else and stay the same object (an
 *  invitation opened on another device): what a module still holds must not write to them. */
const givenUp = new WeakMap<Participant, number>();

/** Plain text on one line: what a module writes stands in the core's own page. */
const oneLine = (v: unknown, max: number): string =>
  Array.from(String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
/** A page on this instance, nothing else: no scheme, no other host. The first segment holds no
 *  colon, so what follows the slash is not an address of its own either (`/https://…`). */
const ownPath = (v: unknown): string | undefined =>
  (typeof v === 'string' && v.length <= MAX_LINK && /^\/[\w.~%-]+(?:[/?#][^\s\\]*)?$/.test(v) ? v : undefined);

/**
 * CallPort.status. `stillHere` answers whether host and guest are both still in the room;
 * `publish` sends a participant their lines (statusesOf).
 */
export function statusOf(token: string, module: string, stillHere: (r: ActionRun) => boolean, publish: (p: Participant) => void): ActionStatus | null {
  const r = typeof token === 'string' ? byToken.get(token) : undefined;
  if (!r || r.module !== module || r.state !== 'redeemed') return null;
  const known = handles.get(r);
  if (known) return known;
  const [host, guest] = [givenUp.get(r.host), givenUp.get(r.guest)];
  const both = () => stillHere(r) && givenUp.get(r.host) === host && givenUp.get(r.guest) === guest;
  const tell = () => { publish(r.host); publish(r.guest); };
  const status: ActionStatus = {
    set(line) {
      const label = oneLine(line?.label, MAX_LABEL);
      const text = oneLine(line?.text, MAX_TEXT);
      if (!both() || !(label || text)) return false;
      const next: StatusLine = { id: r.id, host: r.host, guest: r.guest, label, text, active: line.active === true, guestPath: ownPath(line.guestPath) };
      const now = lines.get(r.id);
      lines.set(r.id, next);
      // The same line again reaches nobody: a module may simply write it at every tick.
      if (!now || now.label !== label || now.text !== text || now.active !== next.active || now.guestPath !== next.guestPath) tell();
      return true;
    },
    clear() { if (lines.delete(r.id)) tell(); },
  };
  handles.set(r, status);
  return status;
}

/** The lines this participant sees, oldest first. The link is the guest's own. */
export function statusesOf(p: Participant): Array<{ id: string; with: string; label: string; text: string; active: boolean; path?: string }> {
  return [...lines.values()].filter((l) => l.host === p || l.guest === p).map((l) => ({
    id: l.id, with: (l.host === p ? l.guest : l.host).peerId, label: l.label, text: l.text, active: l.active,
    ...(l.guest === p && l.guestPath ? { path: l.guestPath } : {}),
  }));
}

/** A participant left, or their seat goes to somebody else: their lines go for good. Returns the people on the other side, to be told. */
export function endStatusesOf(p: Participant): Participant[] {
  givenUp.set(p, (givenUp.get(p) ?? 0) + 1);
  const others = new Set<Participant>();
  for (const l of lines.values()) if (l.host === p || l.guest === p) { lines.delete(l.id); others.add(l.host === p ? l.guest : l.host); }
  return [...others];
}

/** For the test. */
export function openRunCount(): number { sweepRuns(); return runs.size; }
