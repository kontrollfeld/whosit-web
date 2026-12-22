// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page after a call — a module's (ports `AfterCallPage`, `AfterCallPort`).
 *
 *   call starts   every participant gets a ticket with `ready` — only while a module's
 *                 after-call page is on
 *   call ends     the page shows the module's page under the end message, the ticket in its
 *                 address (`?t=…`)
 *   module        exchanges the ticket for the FACTS of the call, once: role, mode, whether a
 *                 wallet was used, how long it took. Never who took part, never the room.
 *
 * What the ticket proves is narrow and useful: the person holding it was in a call that really
 * started on this instance. A module can therefore ask "how was it?" without opening a form to
 * anyone who finds its address — one answer per participant and call — and without learning
 * anything about the person.
 *
 * The ticket is a random handle, kept in memory only, and holds no reference to the participant
 * (who is gone long before the ticket). A restart forgets every ticket: a lost
 * answer, never a wrong one.
 */
import { randomBytes } from 'crypto';
import type { Participant, Room } from './rooms';
import type { AfterCallFacts } from './core/ports';

/** A ticket is good for a day after the call started — long enough to answer the next morning. */
const TICKET_TTL_MS = 24 * 60 * 60_000;
/** Bounded: the oldest go first. An instance with this many calls a day loses old answers, not memory. */
const MAX_TICKETS = 20_000;

interface Ticket {
  role: AfterCallFacts['role'];
  mode: AfterCallFacts['mode'];
  wallet: boolean;
  group: boolean;
  startedAt: number;
  endedAt?: number;
  expires: number;
  used: boolean;
}

const tickets = new Map<string, Ticket>();
const byParticipant = new WeakMap<Participant, string>();

export function sweepTickets(now = Date.now()): void {
  for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k);
}

/**
 * The ticket for this participant's call — the same one again when `ready` is sent a second time
 * (a page that reconnects, a group call that grows). Facts that can only grow (a wallet presented,
 * a third person) are updated; the start stays.
 */
export function ticketFor(room: Room, p: Participant, now = Date.now()): string {
  const wallet = p.claims !== undefined && Object.keys(p.claims).length > 0;
  const group = room.participants.length > 2;
  const known = byParticipant.get(p);
  const t = known ? tickets.get(known) : undefined;
  if (known && t) {
    t.wallet = t.wallet || wallet;
    t.group = t.group || group;
    return known;
  }
  sweepTickets(now);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value as string);
  const id = randomBytes(32).toString('base64url');
  tickets.set(id, { role: p.role, mode: room.mode, wallet, group, startedAt: now, expires: now + TICKET_TTL_MS, used: false });
  byParticipant.set(p, id);
  return id;
}

/**
 * Someone leaves the call (hangs up, closes the page for good). Their call is over; so is
 * everybody's when fewer than two remain.
 */
export function callLeft(room: Room, p: Participant, now = Date.now()): void {
  const end = (x: Participant) => {
    const id = byParticipant.get(x);
    const t = id ? tickets.get(id) : undefined;
    if (t && t.endedAt === undefined) t.endedAt = now;
  };
  end(p);
  const rest = room.participants.filter((x) => x !== p);
  if (rest.length < 2) rest.forEach(end);
}

function facts(t: Ticket, now: number): AfterCallFacts {
  const seconds = Math.max(0, Math.floor(((t.endedAt ?? now) - t.startedAt) / 10_000) * 10);
  return { role: t.role, mode: t.mode, wallet: t.wallet, group: t.group, seconds, day: new Date(t.startedAt).toISOString().slice(0, 10) };
}

function find(ticket: unknown, now: number): Ticket | undefined {
  if (typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket)) return undefined;
  const t = tickets.get(ticket);
  if (!t || t.used || t.expires <= now) return undefined;
  return t;
}

/** What the ticket stands for, without using it up — for a page that shows its questions first. */
export function checkTicket(ticket: unknown, now = Date.now()): AfterCallFacts | null {
  const t = find(ticket, now);
  return t ? facts(t, now) : null;
}

/** The same, once: afterwards the ticket is spent — one answer per participant and call. */
export function redeemTicket(ticket: unknown, now = Date.now()): AfterCallFacts | null {
  const t = find(ticket, now);
  if (!t) return null;
  t.used = true;
  return facts(t, now);
}
