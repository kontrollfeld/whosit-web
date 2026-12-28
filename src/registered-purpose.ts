// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a registration certificate allows, read out of the certificate itself — for the policy
 * `own-registration` (./wrp-policy).
 *
 * The other policies are written down in source: the registration was granted first, and somebody
 * recorded it in code. Here the certificate is the record. A registrar examined a purpose and a
 * set of attributes and signed both, so copying them into source adds a release and an
 * opportunity to copy them wrongly, but no examination.
 *
 * What takes the place of the reviewed source file is the registrar's SIGNATURE. Nothing in the
 * certificate is believed before `verifyRegistrationCert` has accepted it:
 *
 *   - signed by a key whose certificate one of the pinned registrar CAs issued (./registrar-cas),
 *     and issued within that certificate's validity;
 *   - the right kind of token (`typ: rc-wrp+jwt`, ES256 or ES384 on the matching curve);
 *   - not expired. A certificate without `exp` is refused.
 *
 * And what it can ask for is bounded twice: by the vocabulary of this codebase — an entry with a
 * claim that has no row in ./pid-claims is left out, and named at startup — and by the entries
 * themselves. An entry authorizes ONE exact set of claims, not its subsets, so the result is a
 * list of SELECTIONS, not a list of attributes to combine freely.
 */
import { X509Certificate, verify } from 'node:crypto';
import { PID_DOCTYPE, PID_VCT, pidClaimPaths } from './pid-claims';
import { REGISTRAR_CAS, type RegistrarCa } from './registrar-cas';
import { decodeJwtPayload } from './registration-cert';
import type { AllowedPidAttribute as KnownAttribute } from './wrp-policy';

export type PidFormat = 'mso_mdoc' | 'dc+sd-jwt';
type Path = (string | number)[];

/** One set of attributes the registrar authorized, and the exact claims per format. */
export interface RegisteredSelection {
  attributes: KnownAttribute[];
  /** The claim paths in the certificate's own order: the verifier compares them in order. */
  claims: Partial<Record<PidFormat, Path[]>>;
}

export interface RegisteredPurpose {
  environment: RegistrarCa['environment'];
  /** The purpose in German when the certificate has it, else its first language. */
  text: string;
  /** Every language the certificate states, e.g. { de: '…', en: '…' }. */
  texts: Record<string, string>;
  selections: RegisteredSelection[];
  /** Entries that are not used, as one line each — for the startup log. */
  ignored: string[];
}

const ALGORITHMS: Record<string, { digest: string; curve: string }> = {
  ES256: { digest: 'sha256', curve: 'prime256v1' },
  ES384: { digest: 'sha384', curve: 'secp384r1' },
};
const MAX_PURPOSE = 500;

/**
 * Accept a registration certificate or throw with the reason. Returns the environment of the
 * registrar CA behind it.
 */
export function verifyRegistrationCert(jwt: string, now = Date.now()): RegistrarCa['environment'] {
  const payload = decodeJwtPayload(jwt);
  const [head, body, signature] = jwt.split('.');
  let header: any;
  try { header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')); } catch { throw new Error('unreadable JWT header'); }
  if (header?.typ !== 'rc-wrp+jwt') throw new Error('not a registration certificate (typ is not rc-wrp+jwt)');
  const algorithm = Object.hasOwn(ALGORITHMS, String(header.alg)) ? ALGORITHMS[header.alg] : undefined;
  if (!algorithm) throw new Error('signature algorithm is neither ES256 nor ES384');
  // RFC 7515: a critical header we do not understand makes the token invalid.
  if ('crit' in header) throw new Error('has critical header parameters this service does not know');
  const chain = header.x5c;
  if (!Array.isArray(chain) || typeof chain[0] !== 'string') throw new Error('carries no signing certificate (x5c)');

  let signer: X509Certificate;
  try { signer = new X509Certificate(Buffer.from(chain[0], 'base64')); } catch { throw new Error('unreadable signing certificate (x5c)'); }
  const ca = REGISTRAR_CAS.find((c) => {
    const issuer = new X509Certificate(c.pem);
    return signer.checkIssued(issuer) && signer.verify(issuer.publicKey);
  });
  if (!ca) throw new Error('not signed by a registrar this service knows (src/registrar-cas.ts)');
  if (signer.ca) throw new Error('signed with a CA certificate');
  const key = signer.publicKey;
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== algorithm.curve) {
    throw new Error('the signing key does not fit the signature algorithm');
  }
  const valid = verify(algorithm.digest, Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  if (!valid) throw new Error('the signature does not match');

  const { iat, exp } = payload;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) throw new Error('states no issue or expiry date');
  if (iat * 1000 < Date.parse(signer.validFrom) || iat * 1000 > Date.parse(signer.validTo)) {
    throw new Error('was issued outside the validity of its signing certificate');
  }
  if (iat * 1000 > now + 5 * 60_000) throw new Error('is not valid yet');
  if (exp * 1000 <= now) throw new Error(`expired ${new Date(exp * 1000).toISOString()}`);
  return ca.environment;
}

/** One line of plain text: control characters become spaces, the length is bounded. */
function plain(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, MAX_PURPOSE) : '';
}

/** `purpose` is a list of { lang, value }; earlier drafts and EUDIPLO write `content`. */
function purposeTexts(payload: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of Array.isArray(payload.purpose) ? payload.purpose : []) {
    const lang = /^([a-z]{2})(-|$)/i.exec(String(p?.lang ?? ''))?.[1].toLowerCase();
    const text = plain(p?.value ?? p?.content);
    if (lang && text && !out[lang]) out[lang] = text;
  }
  return out;
}

const pathKey = (p: unknown) => JSON.stringify(p);

/** Is this entry about the PID, i.e. the credential type this instance asks for? */
function isPidEntry(entry: any): entry is { format: PidFormat } {
  if (entry?.format === 'mso_mdoc') return entry.meta?.doctype_value === PID_DOCTYPE;
  const vct = entry?.meta?.vct_values;
  return entry?.format === 'dc+sd-jwt' && Array.isArray(vct) && vct.length === 1 && vct[0] === PID_VCT;
}

/**
 * The attributes whose claims are together exactly the claims of an entry, or null. Exactly: an
 * entry with one claim more would authorize a request this service cannot build.
 */
function attributesOf(format: PidFormat, paths: ReadonlySet<string>, vocabulary: readonly KnownAttribute[]): KnownAttribute[] | null {
  const covered = (a: KnownAttribute) => {
    const own = pidClaimPaths(format, a);
    return own.length > 0 && own.every((p) => paths.has(pathKey(p)));
  };
  const count = (list: KnownAttribute[]) => new Set(list.flatMap((a) => pidClaimPaths(format, a).map(pathKey))).size;
  // The whole PID is one attribute; the single ones it contains would describe it incompletely.
  if (covered('pid_all')) return count(['pid_all']) === paths.size ? ['pid_all'] : null;
  const single = vocabulary.filter((a) => a !== 'pid_all' && covered(a));
  return single.length > 0 && count(single) === paths.size ? single : null;
}

/**
 * Verify a certificate and read it. `vocabulary` is every attribute this codebase can ask a wallet
 * for — the outer bound. Throws when the certificate is not accepted or nothing in it can be used.
 */
export function readRegisteredPurpose(
  jwt: string, vocabulary: readonly KnownAttribute[], now = Date.now(),
): RegisteredPurpose {
  const environment = verifyRegistrationCert(jwt, now);
  const payload = decodeJwtPayload(jwt);
  const texts = purposeTexts(payload);
  const text = texts.de ?? Object.values(texts)[0];
  if (!text) throw new Error('states no purpose');

  const selections: RegisteredSelection[] = [];
  const ignored: string[] = [];
  for (const [i, entry] of (Array.isArray(payload.credentials) ? payload.credentials : []).entries()) {
    // The standard says `claims`, the EUDI Hub writes `claim`.
    const claims = Array.isArray(entry?.claims) ? entry.claims : Array.isArray(entry?.claim) ? entry.claim : [];
    const paths: Path[] = claims.map((c: any) => c?.path);
    if (!isPidEntry(entry)) { ignored.push(`entry ${i + 1}: not the PID in a format this service requests`); continue; }
    const format = entry.format;
    const keys = new Set(paths.map(pathKey));
    const attributes = keys.size === paths.length ? attributesOf(format, keys, vocabulary) : null;
    if (!attributes) { ignored.push(`entry ${i + 1} (${format}): claims this service cannot request as one set`); continue; }
    let selection = selections.find((s) => sameSet(s.attributes, attributes));
    if (!selection) selections.push(selection = { attributes, claims: {} });
    selection.claims[format] ??= paths;
  }
  if (!selections.length) throw new Error('lists no set of PID attributes this service can request');
  return { environment, text, texts, selections, ignored };
}

export function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}
