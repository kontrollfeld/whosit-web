// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * EUDI_PROXY_SECRET — answer only what came through the operator's own proxy.
 *
 * A password in front of an instance, an address filter or a request limit at the proxy hold only
 * for requests that pass the proxy. On a container network shared with other services, a neighbour
 * can talk to this port directly and meets none of them, and it can name any address in
 * X-Forwarded-For (./rate-limit believes a private peer).
 *
 * With the variable set, the proxy adds the header `x-proxy-secret` with the same value to every
 * request, WebSocket upgrades included, and everything without it is refused. Unset, nothing
 * changes.
 *
 * GET /health from this machine stays open: the image's own health check asks 127.0.0.1.
 */
import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingMessage } from 'http';

export const PROXY_HEADER = 'x-proxy-secret';
const MIN_LENGTH = 32;

const SECRET = (process.env.EUDI_PROXY_SECRET || '').trim();
if (SECRET && SECRET.length < MIN_LENGTH) {
  console.error(`EUDI_PROXY_SECRET is shorter than ${MIN_LENGTH} characters — not starting. Create one with: openssl rand -hex 32`);
  process.exit(1);
}
const digest = (v: string) => createHash('sha256').update(v).digest();
const EXPECTED = SECRET ? digest(SECRET) : null;

const isLoopback = (addr: string | undefined): boolean =>
  !!addr && (addr === '::1' || /^(::ffff:)?127\./.test(addr));

/** True when the request may be answered. The header is removed, so nothing behind sees it. */
export function fromProxy(req: IncomingMessage): boolean {
  if (!EXPECTED) return true;
  const given = req.headers[PROXY_HEADER];
  delete req.headers[PROXY_HEADER];
  if (typeof given === 'string' && timingSafeEqual(digest(given), EXPECTED)) return true;
  return req.method === 'GET' && !req.headers.upgrade
    && (req.url || '').split('?')[0] === '/health' && isLoopback(req.socket.remoteAddress);
}
