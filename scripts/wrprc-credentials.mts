// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the registration certificate (WRPRC) has to authorize for THIS configuration.
 *
 * EUDIPLO compares every outgoing DCQL credential EXACTLY against the certificate's
 * `credentials` claim (see src/registration-cert.ts). A room may ask for any non-empty subset
 * of the wallet-requestable attributes, and each subset is a different claims array — so the
 * registration has to list each of them. This prints that list, built by the same
 * `buildDcql` the server uses, so it cannot drift from what actually goes on the wire.
 *
 * The further credentials a module's catalog offers (in a call, or a module's own page) are
 * listed too, one entry each, built by the same `buildCatalogDcql` — so this loads the configured
 * modules (EUDI_MODULES) once, as the server does at start.
 *
 * With EUDI_REGISTRATION_CERT(_FILE) set it also says which entries the current certificate
 * is missing, and exits 1 when any are.
 *
 *   npm run wrprc:credentials            JSON for the registrar application
 *   npm run wrprc:credentials -- --check only the coverage report
 *
 * For a registration of your own purpose (EUDI_WRP_POLICY=own-registration), BEFORE you have the
 * certificate — name what you want to ask for:
 *
 *   npm run wrprc:credentials -- --own given_name,family_name,birth_date
 *
 * prints the full set and, when it contains more than the two names, the names alone: the set a
 * host shows a guest and signs in with. In both formats, the full set first (see the README).
 */
import { buildDcql, profilesFor, selectedProfiles, type SemanticAttr } from '../src/credential-profiles';
import { KNOWN_PID_ATTRIBUTES, REGISTERED_SELECTIONS, WALLET_REQUESTABLE } from '../src/wrp-policy';
import { PID_DOCTYPE, PID_VCT, pidClaimPaths } from '../src/pid-claims';
import { canonicalJson, loadRegistrationCert, registrableShape, uncoveredCredentials } from '../src/registration-cert';
import { buildCatalogDcql, loadCatalog, setCatalogSource } from '../src/credential-catalog';
import { loadExtensions } from '../src/module-loader';

const own = process.argv.indexOf('--own');
if (own > 0) {
  const wanted = (process.argv[own + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const known = KNOWN_PID_ATTRIBUTES.filter((a) => a !== 'pseudonym_id');
  const unknown = wanted.filter((a) => !(known as readonly string[]).includes(a));
  if (!wanted.length || unknown.length || (wanted.includes('pid_all') && wanted.length > 1)) {
    console.error(unknown.length ? `unknown: ${unknown.join(', ')}` : 'name the attributes, comma-separated (pid_all only alone)');
    console.error(`known: ${known.join(', ')}`);
    process.exit(2);
  }
  const full = known.filter((a) => wanted.includes(a));
  const names = known.filter((a) => a === 'given_name' || a === 'family_name');
  const sets = full.length > names.length && names.every((a) => full.includes(a)) ? [full, names] : [full];
  const list = sets.flatMap((set) => [
    // pid_all is asked as SD-JWT VC only (profilesFor in src/credential-profiles.ts).
    ...(set.includes('pid_all') ? [] : [{ format: 'mso_mdoc' as const, meta: { doctype_value: PID_DOCTYPE } }]),
    { format: 'dc+sd-jwt' as const, meta: { vct_values: [PID_VCT] } },
  ].map((c) => ({ ...c, claims: set.flatMap((a) => pidClaimPaths(c.format, a)).map((path) => ({ path })) })));
  console.log(JSON.stringify(list, null, 2));
  process.exit(0);
}

const attrs = [...WALLET_REQUESTABLE] as SemanticAttr[];
const profiles = selectedProfiles();

const subsets: SemanticAttr[][] = REGISTERED_SELECTIONS ? REGISTERED_SELECTIONS.map((s) => [...s]) : [];
if (!REGISTERED_SELECTIONS) for (let mask = 1; mask < 1 << attrs.length; mask++) subsets.push(attrs.filter((_, i) => mask & (1 << i)));

const entries = new Map<string, { what: string; shape: ReturnType<typeof registrableShape> }>();
for (const subset of subsets) {
  for (const cred of buildDcql(REGISTERED_SELECTIONS ? profilesFor(subset) : profiles, subset).credentials) {
    if (!cred.claims.length) continue; // a profile that can express none of these asks nothing
    const shape = registrableShape(cred);
    const key = canonicalJson(shape);
    if (!entries.has(key)) entries.set(key, { what: `${cred.format} [${subset.join(', ')}]`, shape });
  }
}

// The catalog: every claim of an entry, always — a catalog query never asks for a subset.
// Modules and the catalog log while loading; stdout is the JSON for the application, so their
// lines go to stderr.
const { log, info, debug } = console;
console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
let catalog: ReturnType<typeof loadCatalog>;
try {
  const ext = await loadExtensions();
  setCatalogSource(ext.credentialCatalog ?? null);
  catalog = loadCatalog();
} finally {
  Object.assign(console, { log, info, debug });
}
for (const c of catalog) {
  for (const cred of buildCatalogDcql(c).credentials) {
    const shape = registrableShape(cred);
    const key = canonicalJson(shape);
    if (!entries.has(key)) entries.set(key, { what: `catalog ${c.id} (${c.label})`, shape });
  }
}

const checkOnly = process.argv.includes('--check');
if (!checkOnly) {
  console.error(`# ${entries.size} credential entries for profiles [${profiles.map((p) => p.id).join(', ')}], attributes [${attrs.join(', ')}]${catalog.length ? `, catalog [${catalog.map((c) => c.id).join(', ')}]` : ''}`);
  console.log(JSON.stringify([...entries.values()].map((e) => e.shape), null, 2));
}

const cert = loadRegistrationCert();
if (!cert) {
  console.error('# No EUDI_REGISTRATION_CERT(_FILE) set — nothing to check against.');
  process.exit(0);
}
const missing = [...entries.values()].filter((e) =>
  uncoveredCredentials({ credentials: [{ id: 'x', ...e.shape }] } as any, cert.payload).length > 0);
const exp = typeof cert.payload.exp === 'number' ? new Date(cert.payload.exp * 1000).toISOString() : 'none';
console.error(`# ${cert.source}: ${entries.size - missing.length}/${entries.size} covered, exp ${exp}`);
for (const m of missing) console.error(`#   missing: ${m.what}`);
process.exit(missing.length ? 1 : 0);
