// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Withdrawn scheduled calls.
 *
 * WHY. A scheduled call's links are stateless (./invite-token): signed, and valid until they
 * expire. That is what lets them survive restarts and deployments — and what makes a CANCELLED
 * appointment a problem. The calendar entry is gone, but the guest's link in their mail still
 * opens the room, and so does the old link of an appointment that was moved and got new ones.
 *
 * WHAT. A short list of room ids whose invitations no longer count, kept in the instance's data
 * directory so it survives a restart. verifyInvite() asks it after the signature: a withdrawn
 * room is refused with its own reason, for host and guest alike.
 *
 * WHAT IT HOLDS. Room ids and an expiry — no names, no addresses, no times of an appointment
 * beyond that expiry. An entry is kept until no invitation for that room could still be valid:
 * the latest start the core accepts plus the longest duration plus the tail, so no expiry has to
 * be passed in and a caller cannot shorten it.
 */
import fs from 'fs';
import path from 'path';

/** Longest any invitation can live from now: 400 days ahead + 12 h + the 2 h tail, rounded up. */
const KEEP_S = 401 * 24 * 60 * 60;
/** A list this long is not a cancelled appointment or two; refuse more rather than grow without bound. */
const MAX_ENTRIES = 50_000;

function file(): string {
  const base = process.env.EUDI_DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(process.cwd(), 'data'));
  return path.join(base, 'revoked-invites.json');
}

/** room id → seconds since epoch after which the entry may go. */
let cache: Map<string, number> | null = null;

function load(): Map<string, number> {
  if (cache) return cache;
  cache = new Map();
  try {
    const doc = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const [room, until] of Object.entries(doc?.rooms ?? {})) {
      if (typeof until === 'number') cache.set(room, until);
    }
  } catch (e: any) {
    // No file yet is the normal case. Anything else is said, and the list starts empty — a
    // broken file must not stop every scheduled call on the instance.
    if (e?.code !== 'ENOENT') console.warn(`[invite] revoked list unreadable, starting empty: ${e?.message || e}`);
  }
  return cache;
}

function save(list: Map<string, number>): void {
  const f = file();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ rooms: Object.fromEntries(list) }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

export function isRevoked(room: string): boolean {
  const until = load().get(room);
  return until !== undefined && until > Date.now() / 1000;
}

/**
 * Withdraw every invitation for this room. Idempotent. Throws when the list cannot be written —
 * a caller must not report a cancellation that did not happen.
 */
export function revokeRoom(room: string): void {
  const list = load();
  const now = Math.floor(Date.now() / 1000);
  for (const [r, until] of list) if (until <= now) list.delete(r);
  if (!list.has(room) && list.size >= MAX_ENTRIES) throw new Error('revoked list full');
  list.set(room, now + KEEP_S);
  save(list);
}

/** Tests only: forget the in-memory copy so the next call reads the file again. */
export function _resetForTests(): void {
  cache = null;
}
