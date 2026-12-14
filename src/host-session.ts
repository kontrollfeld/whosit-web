// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Host sign-in that lasts as long as the browser tab — on an instance with a host list only.
 *
 * WHY. On such an instance a host first signs in with the wallet (./host-gate), and then shows
 * their ID to the guest for each call. Without a session the sign-in had to be repeated on every
 * page load. The sign-in is now its own step, and it is remembered for the tab.
 *
 * WHAT THE TAB KEEPS. A token `payload.signature`, kept in `sessionStorage` — gone when the tab is
 * closed, never sent anywhere by the browser on its own, no cookie. The payload holds a version,
 * an expiry and the person as a KEYED DIGEST of the normalised name, never the name itself: the
 * token names nobody to someone who reads it.
 *
 * WHAT THE SERVER CHECKS on join: the signature, the expiry, and that the digest matches an entry
 * of the list AS IT STANDS NOW — a name taken off the list stops working at once, without waiting
 * for any token to run out.
 *
 * THE KEY lives in this process only and is new on every start. A restart or an update therefore
 * signs every host out. That is deliberate: no secret to configure, store or rotate, and the
 * worst case of a lost token is bounded by the next deployment and by the expiry.
 *
 * WHAT IT DOES NOT DO. It admits a host to arrange calls; it is not the identity a guest sees.
 * For each call the host presents again, bound to that call (see the webhook in ./server).
 *
 * NAMED HONESTLY: inside its tab the token is a bearer credential. Script running in the page
 * could read it — and could equally drive the page itself; the Content-Security-Policy is the
 * defence there, not this token.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { currentHostEntries, hostGateActive, normalizeHostName } from './host-gate';

const KEY = randomBytes(32);

/** How long a sign-in lasts at most, even in a tab that stays open. A working day and then some. */
export const HOST_SESSION_TTL_S = 12 * 60 * 60;

/** Tokens are short; anything far longer is not one of ours and is not worth hashing. */
const MAX_TOKEN = 512;

function mac(label: string, data: string): string {
  return createHmac('sha256', KEY).update(`${label}\0${data}`).digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The person as the token carries them: a keyed digest of the normalised names. */
function personDigest(normalizedFamily: string, normalizedGiven: string): string {
  return mac('person', `${normalizedFamily}\0${normalizedGiven}`);
}

/**
 * A token for the host who has just met the list. Names as presented; normalised here. `via` says
 * how they signed in — `wallet`, or `module:<id>` for a module's way (a passkey) — and travels in
 * the signed payload with the time, so a module can tell a fresh wallet sign-in from anything else.
 */
export function mintHostSession(familyName: string, givenName: string, now = Date.now(), via = 'wallet'): string {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + HOST_SESSION_TTL_S,
    m: via,
    n: personDigest(normalizeHostName(familyName), normalizeHostName(givenName)),
  })).toString('base64url');
  return `${payload}.${mac('session', payload)}`;
}

/**
 * The list entry this token admits right now, or null — for anything malformed, forged, expired,
 * or naming a person no longer on the list, and always without a host list.
 */
export function hostSessionEntry(token: unknown, now = Date.now()): { family: string; given: string; via: string; signedInAt: number } | null {
  if (!hostGateActive()) return null;
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature || !sameText(signature, mac('session', payload))) return null;
  let body: { v?: unknown; exp?: unknown; n?: unknown; m?: unknown; iat?: unknown };
  try { body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (body?.v !== 1 || typeof body.exp !== 'number' || typeof body.n !== 'string') return null;
  if (body.exp * 1000 <= now) return null;
  const person = body.n;
  const e = currentHostEntries().find((x) => sameText(personDigest(x.family, x.given), person));
  if (!e) return null;
  // Tokens without `m`/`iat` were all made by a wallet sign-in (before modules could sign in).
  const via = typeof body.m === 'string' ? body.m : 'wallet';
  const iat = typeof body.iat === 'number' ? body.iat : body.exp - HOST_SESSION_TTL_S;
  return { family: e.family, given: e.given, via, signedInAt: iat * 1000 };
}

/**
 * Does this token admit its holder as host right now? False for anything malformed, forged,
 * expired, or naming a person no longer on the list — and always false without a host list,
 * where there is nothing to be admitted to.
 */
export function hostSessionAdmits(token: unknown, now = Date.now()): boolean {
  return hostSessionEntry(token, now) !== null;
}
