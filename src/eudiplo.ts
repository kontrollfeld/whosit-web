// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Thin transport client for the EUDIPLO verifier instance.
 *
 * EUDIPLO does the OpenID4VP heavy lifting (mdoc/SD-JWT, X.509, signed/encrypted
 * requests). This module is protocol-agnostic: it authenticates (tenant secret rotates →
 * recover via the root account), registers a verifier config from a ready-made DCQL query,
 * and creates the presentation offer. WHAT to ask for (format/type/claim paths/trust
 * framework) and HOW to read the response is decided by `credential-profiles.ts`
 * (`buildDcql`/`normalizeClaims`) — so different OpenID4VP wallets are supported by varying
 * the query, not by changing this transport.
 */
import type { DcqlQuery } from './credential-profiles';
import { normalizeClaims, permittedPidClaimPaths } from './credential-profiles';
import { PolicyViolationError, WRP_PURPOSE_ID, WRP_PURPOSE_TEXT, ownRegistration } from './wrp-policy';
import { createHash } from 'crypto';
import { decodeJwtPayload, registrationCert, uncoveredCredentials } from './registration-cert';

/**
 * WRP compliance: every PID presentation request leaves the process through
 * `ensureVerifierConfig(id, dcql, 'pid')`, which validates the query's claim paths
 * against `wrp-policy.ALLOWED_PID_ATTRIBUTES` and throws `PolicyViolationError`
 * otherwise. That makes the whitelist a property of the EGRESS, not of any one caller:
 * a future code path that hand-builds a DCQL query, or a bug in `buildDcql`, still cannot
 * get an unlisted attribute in front of a wallet.
 *
 * This gate is HARD in both enforcement modes — `EUDI_WRP_STRICT` only decides whether an
 * out-of-scope *request* is refused or narrowed upstream (see wrp-policy.wrpStrict). By
 * the time a query reaches here it must already be in scope, in every mode.
 *
 * The policy itself lives in `./wrp-policy` (no dependencies, auditable in one screen) and
 * is re-exported below so callers have a single import point.
 */
export {
  ALLOWED_PID_ATTRIBUTES,
  RETIRED_ATTRIBUTES,
  WALLET_REQUESTABLE,
  DERIVED_ATTRIBUTES,
  WRP_PURPOSE_ID,
  WRP_PURPOSE_TEXT,
  WRP_COMPLIANCE_NOTE,
  PolicyViolationError,
  assertAllowedAttributes,
  partitionAttributes,
  resolveAttributes,
  isAllowedPidAttribute,
  isWalletRequestable,
  requiresWalletPresentation,
  wrpStrict,
  policyDescriptor,
  type AllowedPidAttribute,
} from './wrp-policy';

/**
 * NO DEFAULTS for the instance address or credentials.
 *
 * Every deployment brings its OWN verifier (its own EUDIPLO instance, its own access
 * certificate on its own domain). A default would let an incompletely configured server run
 * quietly against someone else's host instead of surfacing the configuration error.
 *
 * If something is missing, startup aborts (`assertProductionConfig` in ./core/startup-checks),
 * or the first token request fails with a message naming the missing variable — never its
 * value.
 */
const BASE = (process.env.EUDIPLO_BASE_URL || '').replace(/\/+$/, '');
const ROOT_ID = process.env.EUDIPLO_ROOT_ID || '';
const ROOT_SECRET = process.env.EUDIPLO_ROOT_SECRET || '';
/** This instance's tenant at the verifier. The request appears in the wallet under ITS
 *  certificate — the tenant, not VERIFIER_CLIENT_ID, determines the visible identity. */
const DEFAULT_TENANT_ID = 'kontrollfeld-admin';
const TENANT_ID = process.env.EUDIPLO_CLIENT_ID || DEFAULT_TENANT_ID;

/** Which verifier tenant is in effect — for the startup log and operational checks. */
export function verifierTenantId(): string {
  return TENANT_ID;
}
/**
 * Is this instance running on the DEFAULT tenant?
 *
 * The question is about the effective value, not about whether a variable is set: anyone
 * copying an existing environment into a new deployment HAS set it — to the copied
 * environment's tenant. That is exactly the mix-up this is meant to surface.
 */
export function isDefaultVerifierTenant(): boolean {
  return TENANT_ID === DEFAULT_TENANT_ID;
}
/** The verifier's host name (no scheme, no path) — for the status report; null when unset. */
export function verifierHost(): string | null {
  try { return BASE ? new URL(BASE).host : null; } catch { return null; }
}
/**
 * Fixed credentials of the tenant client. When set, the app authenticates EXCLUSIVELY with
 * them — no root login, no secret rotation. This is the normal case on your own EUDIPLO
 * instance and the safer path: the app then holds only its tenant's rights
 * (`presentation:*`, `registrar:manage`), not `tenants:manage`.
 *
 * Without this variable the legacy path `rotateAndGetToken()` applies — needed for a SHARED
 * instance whose tenant secret one does not know and had to obtain via root. It remains for
 * self-hosters in that situation.
 */
const CLIENT_SECRET = process.env.EUDIPLO_CLIENT_SECRET || '';
export interface Offer {
  uri: string; // same-device (tap to open the wallet on this phone)
  crossDeviceUri: string; // cross-device (render as QR, scan with a separate phone)
  /**
   * EUDIPLO's own session id for this offer — the handle needed to DELETE the session once
   * the call is done with it (see ./verifier-session). NOT `participant.sessionId`: that one
   * belongs to this service, appears in the webhook URL, and means nothing to the verifier.
   *
   * Optional because an older instance (or the dummy) may not report it. Without it the
   * session cannot be purged early and falls back to the instance's TTL — which is why the
   * startup checks name it.
   */
  sessionId?: string;
}

let cachedToken: string | null = null;
let tokenExpiry = 0;
let cachedTenantSecret: string | null = null;


/** Every call to the verifier gives up after 10 s (audit #14, 2026-11-05). Without it a verifier
 *  that hangs holds each offer, config and purge open indefinitely — and a join waits with it. */
const VERIFIER_TIMEOUT_MS = 10_000;
const verifierTimeout = (): AbortSignal => AbortSignal.timeout(VERIFIER_TIMEOUT_MS);

async function sendJson(method: 'POST' | 'PATCH', path: string, body: unknown, token?: string): Promise<any> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: JSON.stringify(body ?? {}), signal: verifierTimeout() });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  if (!res.ok) {
    const err: any = new Error(`EUDIPLO ${path} -> ${res.status}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}
const postJson = (path: string, body: unknown, token?: string): Promise<any> => sendJson('POST', path, body, token);

/**
 * Create the config, or update the one that is there. Up to EUDIPLO 10 the POST does both; since 11
 * it answers 409 for a known id, and the update is a PATCH. A PATCH keeps the fields it is not sent,
 * as the POST did, so the certificate handling in ensureVerifierConfig holds for both.
 */
async function writeVerifierConfig(body: { id: string }, token: string): Promise<void> {
  try {
    await postJson('/api/verifier/config', body, token);
  } catch (e: any) {
    if (e?.status !== 409 || writerActive(e)) throw e;
    const { id, ...fields } = body;
    await sendJson('PATCH', `/api/verifier/config/${encodeURIComponent(id)}`, fields, token);
  }
}

/**
 * EUDIPLO lets one configuration change of a tenant run at a time and refuses every other one with
 * a 409 and this code. Several instances can share a tenant, and all of them save their configs
 * after a restart, so meeting another one is normal: wait and try again.
 */
const writerActive = (e: any): boolean => e?.status === 409 && e.body?.code === 'CONFIG_WRITER_ACTIVE';
/** A change takes some 10 ms. A lock still held after this long was left behind by a crash. */
const WRITER_WAIT_MS = 5_000;

/** Root login → rotate the tenant secret → tenant token. The tenant secret is
 *  not static (it gets rotated), so it is recovered through the root account. */
let rootPathWarned = false;
async function rotateAndGetToken(): Promise<string> {
  // Legacy path for a SHARED instance whose tenant secret one does not know. For the normal
  // case — your own instance — EUDIPLO_CLIENT_SECRET is the way. Without root credentials this
  // path is unusable; the message names variables, not values.
  if (!ROOT_ID || !ROOT_SECRET) {
    throw new Error(
      'EUDIPLO: no verifier access configured. Set EUDIPLO_CLIENT_SECRET (recommended: the ' +
      'fixed tenant client of your own instance) or EUDIPLO_ROOT_ID + EUDIPLO_ROOT_SECRET ' +
      '(the legacy path for a shared instance).',
    );
  }
  if (!rootPathWarned) {
    rootPathWarned = true;
    console.warn(
      '⚠️  DEPRECATED: EUDIPLO_ROOT_ID + EUDIPLO_ROOT_SECRET are in use. This legacy path logs in ' +
      'as root (tenants:manage) on the verifier and rotates the tenant secret on every token ' +
      'request, so this application holds root rights there. Use EUDIPLO_CLIENT_ID + ' +
      'EUDIPLO_CLIENT_SECRET (a fixed tenant client) instead.',
    );
  }
  const root = await postJson('/api/oauth2/token', { client_id: ROOT_ID, client_secret: ROOT_SECRET });
  const rot = await postJson(`/api/client/${TENANT_ID}/rotate-secret`, {}, root.access_token);
  const secret = rot.secret || rot.clientSecret;
  if (!secret) throw new Error('rotate-secret returned no secret');
  cachedTenantSecret = secret;
  const tenant = await postJson('/api/oauth2/token', { client_id: TENANT_ID, client_secret: secret });
  return tenant.access_token;
}

async function getToken(forceRotate = false): Promise<string> {
  if (!forceRotate && cachedToken && Date.now() < tokenExpiry) return cachedToken;

  // Own instance: fixed tenant client, no root involved. `forceRotate` here only means "the
  // token expired, fetch a new one" — nothing is rotated, since rotating a statically
  // configured secret would invalidate one's own configuration.
  if (CLIENT_SECRET) {
    const t = await postJson('/api/oauth2/token', { client_id: TENANT_ID, client_secret: CLIENT_SECRET });
    cachedToken = t.access_token;
    tokenExpiry = Date.now() + 20 * 60 * 1000;
    return cachedToken!;
  }

  // Reuse the last known tenant secret first; only rotate when it no longer works.
  // This keeps secret rotations rare, so other clients of a shared tenant are not
  // repeatedly locked out.
  if (!forceRotate && cachedTenantSecret) {
    try {
      const t = await postJson('/api/oauth2/token', { client_id: TENANT_ID, client_secret: cachedTenantSecret });
      cachedToken = t.access_token;
      tokenExpiry = Date.now() + 20 * 60 * 1000;
      return cachedToken!;
    } catch {
      /* secret was rotated elsewhere → fall through and recover */
    }
  }

  cachedToken = await rotateAndGetToken();
  tokenExpiry = Date.now() + 20 * 60 * 1000;
  return cachedToken!;
}

function extractOffer(data: any): Offer {
  if (typeof data === 'string') return { uri: data, crossDeviceUri: data };
  const uri: string =
    data.uri || data.bootstrapAuthorizationRequestUrl || data.authorizationRequestUri || data.url || '';
  const crossDeviceUri: string = data.crossDeviceUri || uri;
  // `session` is what EUDIPLO 8 calls it (OfferResponse in offer-request.dto.ts) and what
  // the webhook payload repeats. `sessionId` is accepted as well so a renaming upstream does
  // not silently switch the purge off — losing the id costs zero-retention, not the call,
  // and a failure that quiet would never be noticed.
  const sessionId: unknown = data.session ?? data.sessionId;
  return { uri, crossDeviceUri, ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}) };
}

/**
 * Which access certificate signs this instance's requests: the id of an EUDIPLO key chain of type
 * `access` (EUDIPLO_ACCESS_KEY_CHAIN_ID). Unset, EUDIPLO uses the tenant's default. Set it when the
 * tenant holds more than one — for instance one per registrar environment, or the certificate of
 * a new registrar next to the old one while instances move over one by one.
 */
export function accessKeyChainId(): string | null {
  const v = (process.env.EUDIPLO_ACCESS_KEY_CHAIN_ID || '').trim();
  if (!v) return null;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(v)) throw new Error('EUDIPLO_ACCESS_KEY_CHAIN_ID: only letters, digits, . _ - (max 128)');
  return v;
}

/**
 * The id under which a config is registered at EUDIPLO. Configs are shared by every instance of
 * a tenant that asks for the same thing (see credential-profiles' pidConfigId) — fine while they
 * also sign alike. An instance with its own access certificate or its own imported registration
 * certificate gets its own config: otherwise the instance registering last would set both for
 * all the others.
 */
export function verifierConfigId(id: string): string {
  const access = accessKeyChainId();
  const reg = (() => { try { return registrationCert()?.jwt ?? null; } catch { return null; } })();
  if (!access && !reg) return id;
  return `${id}_${createHash('sha1').update(`${access ?? ''}|${reg ?? ''}`).digest('hex').slice(0, 8)}`;
}

const registeredConfigs = new Set<string>();
/** The PID configs this process registered, in order — what ./verifier-status reads back. */
const registeredPidConfigs: string[] = [];
export function registeredPidConfigIds(): readonly string[] {
  return registeredPidConfigs;
}

/** EUDIPLO 9.1 `statusCheckMode` of a verifier config: what to do when the issuer's status list
 *  cannot be fetched. EUDIPLO defaults to `strict` (reject). */
export const STATUS_CHECK_MODES = ['strict', 'best_effort', 'disabled'] as const;
export type StatusCheckMode = typeof STATUS_CHECK_MODES[number];

/**
 * `EUDI_STATUS_CHECK_MODE`, or `undefined` when unset or invalid (startup-checks refuses an
 * invalid value). Sent with every config, because the app writes each config itself: a mode
 * set by hand in the EUDIPLO UI would be lost on the next registration, and a config for a new
 * attribute set would start out `strict` again.
 */
export function statusCheckMode(env: NodeJS.ProcessEnv = process.env): StatusCheckMode | undefined {
  const v = (env.EUDI_STATUS_CHECK_MODE || '').trim();
  return (STATUS_CHECK_MODES as readonly string[]).includes(v) ? (v as StatusCheckMode) : undefined;
}

/**
 * What a verifier config is for. `pid` = the pre-connect identity gate, subject to the
 * WRP attribute whitelist. `catalog` = an in-call credential request (see
 * src/credential-requests.ts): a different credential type with its own
 * claim vocabulary and its own consent step, so the PID whitelist does not apply — but it
 * must be named explicitly, so no caller reaches the unchecked path by forgetting an
 * argument.
 */
export type VerifierConfigKind = 'pid' | 'catalog';

/**
 * Reject a PID query that asks for anything outside the whitelist.
 *
 * Checks the claim PATHS on the wire, not the semantic attribute names a caller passed
 * in — the paths are what the wallet actually receives, so this catches a hand-built
 * query, a drifted profile definition and a tampered claim path alike.
 * Also enforces `intent_to_retain: false` on every claim: a retention flag on the wire
 * would contradict the zero-retention architecture even if the data were then discarded.
 */
function assertPidQueryWithinPolicy(dcql: DcqlQuery): void {
  // Under `own-registration` the certificate IS the permission (./wrp-policy): once it has run out
  // (registrationCert() returns null then) or does not list this exact query, nothing is asked.
  if (ownRegistration()) {
    const cert = registrationCert();
    if (!cert) throw new Error('The registration certificate has expired — this instance asks a wallet for nothing until a new one is configured.');
    if (!dcql.credentials?.length || uncoveredCredentials(dcql, cert.payload).length) {
      throw new PolicyViolationError(['<query-not-in-registration-certificate>']);
    }
  }
  const permitted = permittedPidClaimPaths();
  const rejected: string[] = [];
  for (const cred of dcql.credentials ?? []) {
    for (const claim of cred.claims ?? []) {
      const key = JSON.stringify(claim.path);
      if (!permitted.has(key)) rejected.push(`${cred.format}:${(claim.path ?? []).join('.')}`);
      else if (claim.intent_to_retain) rejected.push(`${cred.format}:${(claim.path ?? []).join('.')}#intent_to_retain`);
    }
  }
  if (rejected.length) throw new PolicyViolationError([...new Set(rejected)]);
}

/**
 * What goes into `registration_cert` of a verifier config (EUDIPLO 10 schema). `null` removes
 * a stored certificate; leaving the field out keeps whatever EUDIPLO holds.
 */
type RegistrationCertSpec =
  | { jwt: string; purpose?: { lang: string; content: string }[]; privacy_policy?: string }
  | { purpose: { lang: string; content: string }[]; privacy_policy?: string }
  | null;

/** The certificate EUDIPLO holds for a config, as `GET /api/verifier/config/:id` returns it. */
interface StoredRegistrationCert {
  jwt?: string;
  purpose?: { lang: string; content: string }[];
  privacy_policy?: string;
}

/**
 * The registration certificate spec for config `id`, or undefined (field left out).
 *
 * Two routes, see ./registration-cert:
 *
 * 1. IMPORTED — `EUDI_REGISTRATION_CERT(_FILE)` holds a JWT from the registrar. It must cover
 *    the query exactly. For PID a certificate that does not is an error HERE, because EUDIPLO
 *    would refuse the config. Catalog queries (Pro, other credential types) are normally not
 *    covered by the PID registration, so they get the certificate only when it does cover them.
 * 2. STORED AT EUDIPLO — the operator requests the certificate for this config from the EUDI Hub
 *    through EUDIPLO (EUDIPLO 10 has no other registrar), and EUDIPLO keeps it in the config's
 *    `registration_cert`. Measured on 10.1.0 (2026-11-25): a save that carries
 *    `registration_cert` without the JWT REMOVES it; a save that leaves the field out keeps it
 *    but skips EUDIPLO's check that it still covers the query. So a stored JWT is sent back as
 *    it is, after the same coverage check as route 1, and EUDIPLO checks it again. Without one,
 *    a PID config gets only purpose and privacy policy, which the EUDI Hub request then uses.
 *
 * `stored` is what EUDIPLO holds for the config, undefined when it has none.
 */
function registrationCertFor(
  id: string,
  dcql: DcqlQuery,
  kind: VerifierConfigKind,
  stored: StoredRegistrationCert | undefined,
): RegistrationCertSpec | undefined {
  const cert = registrationCert();
  if (cert) {
    const missing = uncoveredCredentials(dcql, cert.payload);
    if (!missing.length) return { jwt: cert.jwt };
    if (kind === 'catalog') return undefined;
    throw new Error(
      `Registration certificate (${cert.source}) does not cover verifier config ${id}: credential(s) ` +
      `${missing.join(', ')} are not listed in its \`credentials\` claim with exactly these claims. ` +
      'Run `npm run wrprc:credentials` for the entries the registration has to contain.',
    );
  }
  if (stored?.jwt) {
    let missing: string[];
    try { missing = uncoveredCredentials(dcql, decodeJwtPayload(stored.jwt)); } catch { missing = dcql.credentials.map((c) => c.id); }
    if (!missing.length) {
      return {
        jwt: stored.jwt,
        ...(stored.purpose?.length ? { purpose: stored.purpose } : {}),
        ...(stored.privacy_policy ? { privacy_policy: stored.privacy_policy } : {}),
      };
    }
    // A catalog query the stored certificate no longer covers: drop it rather than keep a
    // certificate EUDIPLO would no longer check and the wallet would refuse.
    if (kind === 'catalog') return null;
    throw new Error(
      `The registration certificate EUDIPLO holds for verifier config ${id} does not cover the query: ` +
      `credential(s) ${missing.join(', ')} are not listed in it with exactly these claims. Request a new ` +
      'one for this config from the EUDI Hub (EUDIPLO UI, the presentation config\'s registration certificate).',
    );
  }
  if (kind !== 'pid') return undefined;
  const privacy = (process.env.EUDI_PRIVACY_POLICY_URL || '').trim();
  return {
    purpose: [{ lang: 'de', content: WRP_PURPOSE_TEXT }],
    ...(privacy ? { privacy_policy: privacy } : {}),
  };
}

/** The `registration_cert` EUDIPLO holds for config `id`; undefined when there is none or the config is new. */
async function storedRegistrationCert(id: string, token: string): Promise<StoredRegistrationCert | undefined> {
  const res = await fetch(`${BASE}/api/verifier/config/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: verifierTimeout(),
  });
  if (res.status === 404) return undefined;
  if (!res.ok) {
    const err: any = new Error(`EUDIPLO GET /api/verifier/config/${id} -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const cfg: any = await res.json().catch(() => null);
  const rc = cfg?.registration_cert;
  return rc && typeof rc === 'object' ? rc : undefined;
}

/** PID configs that have no registration certificate at EUDIPLO, each named once per process. */
const warnedWithoutCertificate = new Set<string>();
function warnIfWithoutCertificate(id: string, spec: RegistrationCertSpec | undefined): void {
  if ((spec && 'jwt' in spec) || warnedWithoutCertificate.has(id)) return;
  warnedWithoutCertificate.add(id);
  console.error(
    `[eudiplo] ⚠️ Verifier config ${id} has NO registration certificate. Wallets that require one ` +
    '(the German wallet does) refuse every sign-in. Import one with EUDI_REGISTRATION_CERT_FILE, or request ' +
    'it for this config from the EUDI Hub in the EUDIPLO UI — see the README, "Registration certificate".',
  );
}

/** Register (idempotently) a verifier config from a ready-made DCQL query. The query is
 *  built profile-aware by `credential-profiles.buildDcql` (mdoc and/or SD-JWT etc.).
 *  `kind: 'pid'` additionally enforces the WRP whitelist — see assertPidQueryWithinPolicy.
 *  The check runs BEFORE the registration cache, so a cached id can't skip it. */
export async function ensureVerifierConfig(logicalId: string, dcql: DcqlQuery, kind: VerifierConfigKind): Promise<void> {
  if (kind === 'pid') assertPidQueryWithinPolicy(dcql);
  const id = verifierConfigId(logicalId);
  const access = accessKeyChainId();
  if (registeredConfigs.has(id)) return;
  const formats = [...new Set(dcql.credentials.map((c) => c.format))].join('+');
  const purpose = kind === 'pid' ? ` purpose=${WRP_PURPOSE_ID}` : '';
  const statusMode = statusCheckMode();
  const giveUp = Date.now() + WRITER_WAIT_MS;
  let pause = 50, serverErrors = 0, renewToken = false, renewed = false;
  for (;;) {
    const token = await getToken(renewToken);
    renewToken = false;
    try {
      // Read before write: a certificate requested from the EUDI Hub lives only in this config
      // at EUDIPLO, and the save below must not throw it away (see registrationCertFor).
      // If that read fails, the field is left out: EUDIPLO keeps what it holds, unchecked, and the
      // sign-in goes ahead instead of failing on a lookup.
      // Read again for every attempt: a certificate may have arrived while this one waited.
      let stored: StoredRegistrationCert | undefined;
      let unread = false;
      if (!registrationCert()) {
        try {
          stored = await storedRegistrationCert(id, token);
        } catch (e: any) {
          if (e?.status === 401) throw e;
          unread = true;
          console.warn(`[eudiplo] Could not read verifier config ${id} back (${e?.status ? `HTTP ${e.status}` : e?.message || e}) — saved without touching its registration certificate`);
        }
      }
      const regCert = unread ? undefined : registrationCertFor(logicalId, dcql, kind, stored);
      const body = {
        id,
        description: `OpenID4VP verifier (${formats})${purpose}`,
        lifeTime: 3600,
        // Unset → field omitted → EUDIPLO's default (`strict`).
        ...(statusMode ? { statusCheckMode: statusMode } : {}),
        dcql_query: dcql,
        // EUDIPLO puts it into the request object as `verifier_info` — see ./registration-cert.
        ...(regCert !== undefined ? { registration_cert: regCert } : {}),
        ...(access ? { accessKeyChainId: access } : {}),
      };
      await writeVerifierConfig(body, token);
      registeredConfigs.add(id);
      if (kind === 'pid') {
        registeredPidConfigs.push(id);
        if (!unread) warnIfWithoutCertificate(id, regCert);
      }
      return;
    } catch (e: any) {
      // 500: the other change ended between EUDIPLO's attempt to take the lock and its look at who
      // holds it. Not every 500 is that, hence only two more attempts.
      if ((writerActive(e) || (e?.status === 500 && serverErrors++ < 2)) && Date.now() + pause < giveUp) {
        await new Promise((done) => setTimeout(done, pause * (0.5 + Math.random())));
        pause = Math.min(pause * 2, 500);
        continue;
      }
      if (writerActive(e)) {
        throw new Error(`EUDIPLO: verifier config ${id} was not saved, another configuration change of the tenant is still running or was interrupted (operation ${e.body.operationId ?? 'unknown'}) — an interrupted one has to be released in EUDIPLO`);
      }
      // Any other 409 to the update as well does not mean "exists already" (see writeVerifierConfig): it means
      // the config is file-managed (config import) and refuses API writes. Caching that as
      // success would leave a stale config in place without a word.
      if (e.status === 409) {
        throw new Error(`EUDIPLO: verifier config ${id} is file-managed and refuses API updates — detach it in EUDIPLO or drop it from the config import`);
      }
      if (e.status === 401 && !renewed) { cachedToken = null; renewToken = renewed = true; continue; }
      throw e;
    }
  }
}

/**
 * Authenticated GET — read-only, for the status report (./verifier-status). Throws an error
 * carrying `status` on anything but 2xx, so the caller can say WHICH lookup failed and why.
 */
export async function verifierGet(path: string): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt === 1);
    const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: verifierTimeout() });
    if (res.status === 401 && attempt === 0) { cachedToken = null; continue; }
    const text = await res.text();
    if (!res.ok) {
      const err: any = new Error(`EUDIPLO GET ${path} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    try { return JSON.parse(text); } catch { return text; }
  }
  throw new Error('verifierGet: unreachable');
}

/**
 * What the verifier itself recorded for a presentation, in the shape of its webhook body.
 *
 * The webhook body is NOT evidence. The token in the webhook URL only proves that the caller
 * knows that URL, and the URL is built from the request origin (publicOriginFrom in ./server):
 * behind a proxy that passes a client's X-Forwarded-Host through, an attacker has EUDIPLO send
 * their own failed presentation to a host they control, learns URL and token, and POSTs any
 * name they like to the real endpoint (security review 2026-11-08). EUDIPLO stores status,
 * outcome and the verified credentials BEFORE it sends the webhook (complete- and
 * fail-presentation-response in EUDIPLO 9.1), so this authenticated read-back returns exactly
 * what it verified — and nothing a caller wrote.
 *
 * `known` is the session id noted when the offer was created; the body's `session` is used only
 * when the offer came back without one. Returns `null` when the body names a DIFFERENT session
 * than the one on record: a late callback for an offer that was replaced since. The caller
 * ignores it — it is not the presentation the person is looking at now.
 *
 * Never throws: an unreachable verifier, an unknown session or an unexpected answer all read as
 * a failed presentation. Failing closed costs a rescan; failing open would cost the claim.
 */
export async function confirmedPresentation(body: any, known?: string): Promise<Record<string, unknown> | null> {
  const named = typeof body?.session === 'string' && body.session ? body.session : undefined;
  if (known && named && named !== known) return null;
  const id = known ?? named;
  if (!id) return { status: 'failed', reason: 'no-session-id' };
  try {
    const s = await verifierGet(`/api/session/${encodeURIComponent(id)}`);
    if (!s || typeof s !== 'object') return { status: 'failed', session: id, reason: 'unexpected-answer' };
    return {
      session: id,
      status: s.status,
      ...(s.outcome != null ? { outcome: s.outcome } : {}),
      // Credentials count only on a completed session — a failed one may still list the
      // credentials it rejected (outcome.credentials), never their values.
      ...(s.status === 'completed' && Array.isArray(s.credentials) ? { credentials: s.credentials } : {}),
      ...(s.transaction_data != null ? { transaction_data: s.transaction_data } : {}),
    };
  } catch (e: any) {
    console.warn(`[eudiplo] could not read the presentation back from the verifier: ${e?.status ?? e?.message ?? e}`);
    return { status: 'failed', session: id, reason: 'lookup-failed' };
  }
}

/**
 * Create a verifier offer for the registered config `requestId`. EUDIPLO POSTs the result
 * to `webhookUrl` when the wallet responds.
 *
 * NO `client_id` / `client_id_scheme` in the body: EUDIPLO derives the client_id from the
 * access certificate (`x509_hash:<SHA-256 of the DER>`), so the fields
 * never had an effect. 6.2.0 dropped them silently; since 7.0 the offer schema is strict and
 * answers them with HTTP 400 — every sign-in would fail.
 */
export async function createVerifierOffer(
  webhookUrl: string,
  requestId: string,
  redirectUri?: string,
  transactionData?: readonly Record<string, unknown>[],
): Promise<Offer> {
  const payload: Record<string, unknown> = {
    response_type: 'uri',
    requestId: verifierConfigId(requestId),
    // Channel binding (see ./channel-binding). PER SESSION, not per configuration — the
    // fingerprint belongs to this one call, whereas the configuration is shared. EUDIPLO
    // prefers the session value over the configured one (oid4vp.service.ts).
    ...(transactionData?.length ? { transaction_data: [...transactionData] } : {}),
    // No EUDIPLO-level webhook auth header: instead the caller embeds a per-session
    // secret token in `webhookUrl` (…/webhook/:sessionId?t=<token>), which the server
    // verifies. This authenticates the callback without depending on EUDIPLO's auth
    // schema, and rejects forged POSTs from anyone who only guesses the sessionId.
    webhook: { url: webhookUrl, auth: { type: 'none' } },
    // Same-device return: after the wallet finishes, EUDIPLO redirects the user-agent
    // here. It points at the room URL — on iOS a Universal Link reopens the app, in a
    // browser it returns to the tab. Harmless for cross-device (redirect fires on the
    // wallet device); the webhook + client polling drive the flow regardless.
    ...(redirectUri ? { redirectUri } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt === 1); // force a fresh rotation on retry
    try {
      const data = await postJson('/api/verifier/offer', payload, token);
      const offer = extractOffer(data);
      warnIfUnpurgeable(offer);
      return offer;
    } catch (e: any) {
      if (e.status === 401 && attempt === 0) {
        cachedToken = null; // token went stale → retry with a rotated secret
        continue;
      }
      throw e;
    }
  }
  throw new Error('createVerifierOffer: unreachable');
}

/**
 * One warning, once, when an offer comes back without a session id.
 *
 * Without the id the session cannot be deleted early and stays at the verifier until its TTL
 * sweep — the zero-retention promise then holds only as far as the instance's own
 * configuration reaches. That is a genuine degradation and must be visible; but it is a
 * property of the instance, not of the call, so it is said once rather than on every offer.
 */
let warnedNoSessionId = false;
function warnIfUnpurgeable(offer: Offer): void {
  if (offer.sessionId || warnedNoSessionId || !BASE) return;
  warnedNoSessionId = true;
  console.warn(
    '[eudiplo] the verifier reports no session id with its offers — presented claims can ' +
    'then NOT be deleted right after the call and remain at the verifier until its own ' +
    'SESSION_TTL sweep. Expected with EUDIPLO 8 (field `session` of the offer response); ' +
    'check the version, and lower SESSION_TTL / SESSION_TIDY_UP_INTERVAL there in the meantime.',
  );
}

/**
 * Delete a verifier session at EUDIPLO — hard, not "mark as done".
 *
 * `DELETE /api/session/:id` (session.controller.ts) removes the row that holds the
 * presented claims and cascades to that session's log entries. It is scoped to the caller's tenant
 * and answers 204 even for an id that does not exist, so a double call is harmless and a
 * foreign id is not an information leak either.
 *
 * Callers should go through `verifier-session.purgeVerifierSession`, which owns the policy
 * (when, how loudly to complain, no double calls). This function is the transport only —
 * consistent with the rest of this module.
 *
 * Without a configured instance (dev against the dummy) there is nothing to delete and
 * nothing to complain about.
 */
export async function deleteVerifierSession(sessionId: string): Promise<void> {
  if (!BASE || !sessionId) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt === 1);
    const res = await fetch(`${BASE}/api/session/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: verifierTimeout(),
    });
    if (res.ok || res.status === 404) return; // 204 expected; 404 = already gone, same outcome
    if (res.status === 401 && attempt === 0) {
      cachedToken = null; // token went stale → retry once with a fresh one
      continue;
    }
    const err: any = new Error(
      res.status === 403
        ? 'EUDIPLO refuses DELETE /api/session/:id (403) — the tenant client needs the role ' +
          'presentation:request (the same one that creates the offer)'
        : `EUDIPLO DELETE /api/session/:id -> ${res.status}`,
    );
    err.status = res.status;
    throw err;
  }
}

/** Names from a webhook payload (thin wrapper over the format-aware normalizer). */
export function extractNames(payload: any): { givenName?: string; familyName?: string } {
  const c = normalizeClaims(payload);
  // Under 'pid-full-sandbox' the name arrives inside `pid_all`.
  const given = c.given_name ?? c.pid_all?.given_name;
  const family = c.family_name ?? c.pid_all?.family_name;
  return {
    givenName: given != null ? String(given) : undefined,
    familyName: family != null ? String(family) : undefined,
  };
}

/**
 * Decide whether a webhook payload proves a SUCCESSFUL presentation.
 * Requires a positive signal — an explicit ok-status OR actually-presented claims
 * (normalized across formats). Absence of an error is NOT success (an empty {} must
 * fail), and any explicit error/negative status fails.
 *
 * `presentedClaimCount` lets callers with a NON-PID claim vocabulary (in-call catalog
 * credentials) supply their own "claims actually presented" signal instead of the
 * PID normalizer; the explicit-error/ok status logic stays shared.
 */
/** A code-shaped string: the only kind of payload value that may reach the log. */
const CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (v: unknown): string | undefined =>
  typeof v === 'string' && CODE_SHAPE.test(v) ? v : undefined;

/**
 * The machine-readable reason of a failed presentation. EUDIPLO 9 documents `outcome.error`
 * (e.g. `access_denied` when the user declines); the other places are checked because the
 * shape was only read off the source, never observed for every failure path. Only
 * code-shaped strings count, so nothing else from the payload reaches the log.
 */
export function failureCode(payload: any): string | undefined {
  const p = payload || {};
  const perCredential = Array.isArray(p.outcome?.credentials)
    ? p.outcome.credentials.map((c: any) => codeOf(c?.error)).find(Boolean)
    : undefined;
  return codeOf(p.outcome?.error) ?? codeOf(p.outcome?.failureCode) ?? codeOf(p.failureCode)
    ?? codeOf(p.error) ?? perCredential ?? (p.status === 'cancelled' ? 'cancelled' : undefined);
}

/**
 * Log suffix for a failed presentation: ` (code)`, or — when no code is recognised — the
 * payload's SHAPE (status and field names, never values), so the next failure shows where
 * the code actually sits.
 */
export function failureLogSuffix(payload: any): string {
  const code = failureCode(payload);
  if (code) return ` (${code})`;
  const keysOf = (o: any) => (o && typeof o === 'object' && !Array.isArray(o)
    ? Object.keys(o).filter((k) => CODE_SHAPE.test(k)).slice(0, 20) : []);
  const outcome = keysOf(payload?.outcome);
  return ` (code unknown: status=${codeOf(payload?.status) ?? '-'} keys=[${keysOf(payload).join(',')}]`
    + (outcome.length ? ` outcome=[${outcome.join(',')}]` : '') + ')';
}

export function isVerificationSuccess(payload: any, presentedClaimCount?: number): boolean {
  const p = payload || {};
  // EUDIPLO 9 also calls the webhook for failed, declined and cancelled presentations
  // (`status` + `outcome.result`, no `credentials`).
  const explicitError =
    p.error != null || p.errorDescription != null ||
    p.status === 'failed' || p.status === 'error' || p.status === 'cancelled' ||
    p.verified === false ||
    (p.outcome?.result != null && p.outcome.result !== 'success');
  if (explicitError) return false;
  const explicitOk =
    p.status === 'completed' || p.status === 'valid' ||
    p.state === 'completed' || p.verified === true;
  const count = presentedClaimCount ?? Object.keys(normalizeClaims(p)).length;
  return explicitOk || count > 0;
}
