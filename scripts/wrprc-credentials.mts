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
 */
import { buildDcql, selectedProfiles, type SemanticAttr } from '../src/credential-profiles';
import { WALLET_REQUESTABLE } from '../src/wrp-policy';
import { canonicalJson, loadRegistrationCert, registrableShape, uncoveredCredentials } from '../src/registration-cert';
import { buildCatalogDcql, loadCatalog, setCatalogSource } from '../src/credential-catalog';
import { loadExtensions } from '../src/module-loader';

const attrs = [...WALLET_REQUESTABLE] as SemanticAttr[];
const profiles = selectedProfiles();

const subsets: SemanticAttr[][] = [];
for (let mask = 1; mask < 1 << attrs.length; mask++) subsets.push(attrs.filter((_, i) => mask & (1 << i)));

const entries = new Map<string, { what: string; shape: ReturnType<typeof registrableShape> }>();
for (const subset of subsets) {
  for (const cred of buildDcql(profiles, subset).credentials) {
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
