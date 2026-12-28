// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where each semantic attribute sits in a PID, per format — the tables both directions of the
 * policy need: `credential-profiles.ts` builds a request from them, and `registered-purpose.ts`
 * reads a registration certificate with them. One copy, so the two cannot disagree about what an
 * entry in a certificate means.
 *
 * Imports a type only. `Record<SemanticAttr, …>` makes the compiler refuse an attribute of
 * `KNOWN_PID_ATTRIBUTES` (./wrp-policy) that has no mapping here.
 */
import type { AllowedPidAttribute as SemanticAttr } from './wrp-policy';

export const PID_DOCTYPE = process.env.PID_MDOC_DOCTYPE || 'eu.europa.ec.eudi.pid.1';
/**
 * The mdoc namespace of the national claims: the age groups (`age_over_NN`), `birth_name`,
 * `academic_title`, `source_document_type` and `raw_eid_birth_date` (MDOC_NATIONAL_KEYS). Not the
 * doctype's: the German PID (rulebook 1.0.1) carries them in its national namespace, and only the
 * EU attributes in `eu.europa.ec.eudi.pid.1`. A query for `[eu.europa.ec.eudi.pid.1, age_over_18]`
 * asks a German wallet for a claim it does not hold. Set this to the doctype for a PID that
 * follows the ARF rulebook alone. The name says "age" because the age claim was the first.
 */
const PID_MDOC_AGE_NAMESPACE = process.env.PID_MDOC_AGE_NAMESPACE || 'eu.europa.ec.eudi.pid.de.1';
for (const [name, value] of [['PID_MDOC_DOCTYPE', PID_DOCTYPE], ['PID_MDOC_AGE_NAMESPACE', PID_MDOC_AGE_NAMESPACE]]) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error(`${name}: not a namespace (${JSON.stringify(value)})`);
}
// In the German sandbox the SD-JWT PID is issued with vct `urn:eudi:pid:de:1` by
// preprod.pid-provider.bundesdruckerei.de.
export const PID_VCT = process.env.PID_SDJWT_VCT || 'urn:eudi:pid:de:1';
/**
 * Every attribute of the German PID (rulebook 1.0.1), for `pid_all`: its mdoc element and its
 * SD-JWT VC path. The ORDER is part of the contract — it is the order of the claims in the query,
 * and a registration certificate authorizes an exact claims array, order included (see
 * ./registration-cert). Changing it, or adding a row, needs a new certificate for every instance
 * on the policy that uses it.
 *
 * The mdoc column serves the response side only: a request for `pid_all` goes out as SD-JWT VC
 * (`profilesFor`), and a wallet may still answer a combined request in either format.
 *
 * Left out on purpose: what the German PID does not carry (portrait, sex, document number,
 * expiry and issuance date, the address as one string) and `status`, which is not a claim a
 * verifier requests.
 */
export const FULL_PID: ReadonlyArray<{ mdoc: string; sdjwt: string[] }> = [
  { mdoc: 'family_name', sdjwt: ['family_name'] },
  { mdoc: 'given_name', sdjwt: ['given_name'] },
  { mdoc: 'birth_date', sdjwt: ['birthdate'] },
  // mdoc: a map whose only entry is `locality`; requested whole, since an mdoc path has two parts.
  { mdoc: 'place_of_birth', sdjwt: ['place_of_birth', 'locality'] },
  { mdoc: 'nationality', sdjwt: ['nationalities'] },
  { mdoc: 'resident_street', sdjwt: ['address', 'street_address'] },
  { mdoc: 'resident_postal_code', sdjwt: ['address', 'postal_code'] },
  { mdoc: 'resident_city', sdjwt: ['address', 'locality'] },
  { mdoc: 'resident_state', sdjwt: ['address', 'region'] },
  { mdoc: 'resident_country', sdjwt: ['address', 'country'] },
  { mdoc: 'issuing_authority', sdjwt: ['issuing_authority'] },
  { mdoc: 'issuing_country', sdjwt: ['issuing_country'] },
  { mdoc: 'birth_name', sdjwt: ['birth_name'] },
  { mdoc: 'source_document_type', sdjwt: ['source_document_type'] },
  { mdoc: 'age_over_12', sdjwt: ['age_equal_or_over', '12'] },
  { mdoc: 'age_over_13', sdjwt: ['age_equal_or_over', '13'] },
  { mdoc: 'age_over_14', sdjwt: ['age_equal_or_over', '14'] },
  { mdoc: 'age_over_16', sdjwt: ['age_equal_or_over', '16'] },
  { mdoc: 'age_over_18', sdjwt: ['age_equal_or_over', '18'] },
  { mdoc: 'age_over_21', sdjwt: ['age_equal_or_over', '21'] },
  { mdoc: 'age_over_65', sdjwt: ['age_equal_or_over', '65'] },
  { mdoc: 'academic_title', sdjwt: ['title'] },
  { mdoc: 'raw_eid_birth_date', sdjwt: ['raw_eid_birth_date'] },
];

/** The canonical keys of a `pid_all` value — the mdoc names, in FULL_PID order. */
export const FULL_PID_KEYS: readonly string[] = FULL_PID.map((c) => c.mdoc);

// Semantic attribute → canonical mdoc claim keys. Derived attributes (pseudonym_id) have
// no wallet claim and map to nothing — see WALLET_REQUESTABLE in ./wrp-policy.
export const MDOC_KEYS: Record<SemanticAttr, string[]> = {
  family_name: ['family_name'],
  given_name: ['given_name'],
  age_over_18: ['age_over_18'],
  pseudonym_id: [],
  // Only for policies that explicitly permit them (see WRP_POLICIES). Being listed does NOT
  // make an attribute requestable — it only makes it mappable.
  birth_date: ['birth_date'],
  issuing_country: ['issuing_country'],
  // mdoc carries the address flat in separate fields, SD-JWT as a nested object.
  address: ['resident_street', 'resident_postal_code', 'resident_city', 'resident_country'],
  // ISO 3166-1 alpha-2 codes; the PID rulebook allows more than one.
  nationality: ['nationality'],
  pid_all: FULL_PID.map((c) => c.mdoc),
};

// mdoc claim keys the German PID carries in its national namespace (see PID_MDOC_AGE_NAMESPACE);
// every other key is in the doctype's. The response side needs no counterpart: EUDIPLO merges the
// claims of all namespaces into one object, so `age_over_18` arrives flat whichever namespace
// carried it.
const MDOC_NATIONAL_KEYS: ReadonlySet<string> = new Set([
  'age_over_12', 'age_over_13', 'age_over_14', 'age_over_16', 'age_over_18', 'age_over_21', 'age_over_65',
  'birth_name', 'academic_title', 'source_document_type', 'raw_eid_birth_date',
]);
const mdocNamespace = (key: string) => (MDOC_NATIONAL_KEYS.has(key) ? PID_MDOC_AGE_NAMESPACE : PID_DOCTYPE);

// Semantic attribute → SD-JWT-VC PID claim path(s) (best-effort; see file header note).
export const SDJWT_PATHS: Record<SemanticAttr, (string | number)[][]> = {
  family_name: [['family_name']],
  given_name: [['given_name']],
  age_over_18: [['age_equal_or_over', '18']], // some issuers use a flat 'age_over_18'
  pseudonym_id: [],
  birth_date: [['birthdate']], // SD-JWT VC uses `birthdate`, mdoc `birth_date`
  issuing_country: [['issuing_country']],
  address: [['address']],      // whole object: street_address, locality, postal_code, country
  nationality: [['nationalities']], // SD-JWT VC: plural, an array; mdoc: `nationality`
  pid_all: FULL_PID.map((c) => c.sdjwt),
};

/** The claim paths of one attribute in one format; [] when the wallet has no such claim. */
export function pidClaimPaths(format: 'mso_mdoc' | 'dc+sd-jwt', attr: SemanticAttr): (string | number)[][] {
  // mdoc paths are [namespace, claimKey]; the namespace is the doctype's unless the key is a
  // national one (MDOC_NATIONAL_KEYS).
  return format === 'mso_mdoc' ? (MDOC_KEYS[attr] ?? []).map((k) => [mdocNamespace(k), k]) : SDJWT_PATHS[attr] ?? [];
}
