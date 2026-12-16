// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * WRP policies — the properties that can be silently wrong.
 *
 * Ever since policies became selectable (`EUDI_WRP_POLICY`), three things hang on them that
 * nobody notices when they tip over:
 *   1. An instance WITHOUT the variable must behave exactly as before.
 *   2. What a policy permits must not simultaneously be published as "waived" — /wrp-policy is
 *      meant as a verifiable commitment, not as prose.
 *   3. An unknown policy name must abort startup instead of quietly falling back to the default
 *      registration.
 *   3b. A NARROWING (`EUDI_WRP_NARROW`, added for hosted white-label instances) must only ever
 *      subtract. This is the one property of that variable that matters: if it could add, the
 *      attribute whitelist would no longer live in reviewed source but in a deployment's
 *      environment, and the promise at the top of src/wrp-policy.ts would be void.
 *
 * Plus normalisation: mdoc and SD-JWT name the same claims differently. That once made
 * `birth_date` fall through from mdoc only and `address` from SD-JWT only — requested, presented,
 * discarded. Point 4 pins that down.
 *
 * Usage: npm run test:wrp
 */
import { spawn, spawnSync } from 'node:child_process';

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail}`}`);
  if (!ok) failures++;
}

/** Fetch the policy description from ONE process, without starting a server. */
function describe(env) {
  const r = spawnSync('npx', ['tsx', '-e', `
    import { policyDescriptor, activePolicyName } from './src/wrp-policy';
    console.log(JSON.stringify({ name: activePolicyName(), ...policyDescriptor() }));
  `], { env: { ...process.env, ...env }, encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(line); } catch { return { _raw: r.stdout, _err: r.stderr }; }
}

console.log('\nThe default policy is unchanged');
const std = describe({ EUDI_WRP_POLICY: '' });
check('the name is p2p-call', std.name === 'p2p-call', std.name);
check('permits exactly the four base attributes',
  JSON.stringify(std.allowedAttributes) === JSON.stringify(['given_name', 'family_name', 'age_over_18', 'pseudonym_id']),
  JSON.stringify(std.allowedAttributes));
check('reports date of birth, country and address as waived',
  JSON.stringify(std.retiredAttributes) === JSON.stringify(['birth_date', 'issuing_country', 'address', 'nationality', 'pid_all']),
  JSON.stringify(std.retiredAttributes));
check('does NOT ask the wallet for pseudonym_id',
  !std.walletRequestable.includes('pseudonym_id'), JSON.stringify(std.walletRequestable));

console.log('\nThe public-body policy publishes the truth');
const kommune = describe({ EUDI_WRP_POLICY: 'kommune-buergerservice' });
check('Name übernommen', kommune.name === 'kommune-buergerservice', kommune.name);
check('address is permitted', kommune.allowedAttributes.includes('address'), JSON.stringify(kommune.allowedAttributes));
check('address no longer counts as waived',
  !kommune.retiredAttributes.includes('address'), JSON.stringify(kommune.retiredAttributes));
check('permitted and waived never overlap',
  !kommune.allowedAttributes.some((a) => kommune.retiredAttributes.includes(a)),
  `${JSON.stringify(kommune.allowedAttributes)} ∩ ${JSON.stringify(kommune.retiredAttributes)}`);
check('its own purpose is published',
  kommune.purposeId !== std.purposeId && !!kommune.purposeId, kommune.purposeId);

// The template's earlier name stays valid as an alias — otherwise an already-configured
// EUDI_WRP_POLICY would trigger a startup abort (assertPolicyOrExit lets no unknown name
// through, which is right, but here it would be a self-inflicted outage).
console.log('\nThe old policy name stays valid as an alias');
const alias = describe({ EUDI_WRP_POLICY: 'lhd-buergerservice' });
check('the alias is accepted, with no fallback to the default policy',
  alias.name === 'lhd-buergerservice', alias.name);
check('Alias liefert dieselbe Attributmenge',
  JSON.stringify(alias.allowedAttributes) === JSON.stringify(kommune.allowedAttributes),
  `${JSON.stringify(alias.allowedAttributes)} vs ${JSON.stringify(kommune.allowedAttributes)}`);
check('Alias liefert denselben Zweck', alias.purposeId === kommune.purposeId, alias.purposeId);

// `EUDI_WRP_NARROW` exists so a hosted instance can serve one customer's purpose, which is
// usually narrower than the registration it runs under. Everything below tests the same
// question from different sides: can it ever result in MORE being asked of a wallet?
console.log('\nNarrowing subtracts — and can never add');
const narrowed = describe({ EUDI_WRP_POLICY: 'kommune-buergerservice', EUDI_WRP_NARROW: 'given_name,family_name' });
check('only the named attributes remain',
  JSON.stringify(narrowed.allowedAttributes) === JSON.stringify(['given_name', 'family_name']),
  JSON.stringify(narrowed.allowedAttributes));
check('the narrowing is declared as such', narrowed.narrowed === true, String(narrowed.narrowed));
check('what the registration permits is still published, unnarrowed',
  JSON.stringify(narrowed.registrationPermits) === JSON.stringify(kommune.allowedAttributes),
  `${JSON.stringify(narrowed.registrationPermits)} vs ${JSON.stringify(kommune.allowedAttributes)}`);
// The published waiver has to follow, or /wrp-policy would keep claiming an attribute is in use
// that this instance gave up — the endpoint would lie exactly where it is meant to be checkable.
check('what was narrowed away is published as waived',
  ['birth_date', 'address', 'pseudonym_id'].every((a) => narrowed.retiredAttributes.includes(a)),
  JSON.stringify(narrowed.retiredAttributes));
check('permitted and waived never overlap',
  !narrowed.allowedAttributes.some((a) => narrowed.retiredAttributes.includes(a)),
  JSON.stringify(narrowed.allowedAttributes));
// The point of the whole exercise: nothing outside the policy can get in, whatever the order or
// spelling in the variable.
check('a narrowing is always a SUBSET of the policy',
  narrowed.allowedAttributes.every((a) => kommune.allowedAttributes.includes(a)),
  JSON.stringify(narrowed.allowedAttributes));
const reordered = describe({ EUDI_WRP_POLICY: 'kommune-buergerservice', EUDI_WRP_NARROW: 'family_name, given_name' });
check('order and whitespace in the variable change nothing (the EUDIPLO config id hangs on this)',
  JSON.stringify(reordered.allowedAttributes) === JSON.stringify(narrowed.allowedAttributes),
  `${JSON.stringify(reordered.allowedAttributes)} vs ${JSON.stringify(narrowed.allowedAttributes)}`);

console.log('\nAn unusable narrowing aborts startup');
const narrowRuns = [
  ['an attribute the policy does not permit', { EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: 'given_name,address' }, /address/],
  ['an attribute that does not exist at all', { EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: 'lieblingsfarbe' }, /lieblingsfarbe/],
  ['only derived attributes — a wallet prompt with no claim', { EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: 'pseudonym_id' }, /derived/i],
];
for (const [label, env, expect] of narrowRuns) {
  const r = spawnSync('npx', ['tsx', '-e', `import { assertNarrowOrExit } from './src/wrp-policy'; assertNarrowOrExit();`],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  check(`${label} -> exit 1`, r.status === 1, `status=${r.status}`);
  check(`${label}: the message says what is wrong`, expect.test(r.stderr || ''), (r.stderr || '').slice(0, 160));
}
// Without the variable this must be a complete no-op, or every existing instance would be at
// risk from a check written for a feature it does not use.
const noNarrow = spawnSync('npx', ['tsx', '-e', `import { assertNarrowOrExit } from './src/wrp-policy'; assertNarrowOrExit(); console.log('weiter');`],
  { env: { ...process.env, EUDI_WRP_POLICY: 'p2p-call', EUDI_WRP_NARROW: '' }, encoding: 'utf8' });
check('no narrowing -> no abort', noNarrow.status === 0 && /weiter/.test(noNarrow.stdout || ''), `status=${noNarrow.status}`);
check('an instance without the variable is unchanged',
  JSON.stringify(describe({ EUDI_WRP_POLICY: '' }).allowedAttributes) === JSON.stringify(std.allowedAttributes),
  'default drifted');
check('and does not declare itself narrowed', std.narrowed === false, String(std.narrowed));

console.log('\nAn unknown policy aborts startup');
const bad = spawnSync('npx', ['tsx', '-e', `import './src/wrp-policy'; import { assertPolicyOrExit } from './src/wrp-policy'; assertPolicyOrExit();`],
  { env: { ...process.env, EUDI_WRP_POLICY: 'does-not-exist' }, encoding: 'utf8' });
check('Exit-Code 1', bad.status === 1, `status=${bad.status}`);
check('the message names the wrong name', /does-not-exist/.test(bad.stderr || ''), (bad.stderr || '').slice(0, 120));
check('the message names the known names', /p2p-call/.test(bad.stderr || ''), (bad.stderr || '').slice(0, 120));

console.log('\nThe tenant-screening policy: sandbox only, and says so');
{
  const m = describe({ EUDI_WRP_POLICY: 'immobilien-mieterpruefung' });
  check('asks for name, date of birth and address', JSON.stringify(m.walletRequestable) === JSON.stringify(['given_name', 'family_name', 'birth_date', 'address']), JSON.stringify(m.walletRequestable));
  check('labelled sandbox-only in the descriptor', m.status === 'sandbox-only', m.status);
  check('and in the purpose the wallet is shown', /Sandbox/.test(m.purposeText), m.purposeText);
  check('the default policy is labelled registered', std.status === 'registered', std.status);
  const n = describe({ EUDI_WRP_POLICY: 'immobilien-mieterpruefung', EUDI_WRP_NARROW: 'given_name,family_name,birth_date' });
  check('narrowable like any other', JSON.stringify(n.walletRequestable) === JSON.stringify(['given_name', 'family_name', 'birth_date']) && n.narrowed === true, JSON.stringify(n));
  const start = spawnSync('npx', ['tsx', '-e', `import { assertPolicyOrExit } from './src/wrp-policy'; assertPolicyOrExit(); console.log('weiter');`],
    { env: { ...process.env, EUDI_WRP_POLICY: 'immobilien-mieterpruefung' }, encoding: 'utf8' });
  check('starts, with a warning at every start', start.status === 0 && /weiter/.test(start.stdout) && /SANDBOX ONLY/.test(start.stderr), `${start.status} ${start.stderr.slice(0, 160)}`);
}

console.log('\nThe catalogue lists every policy once, with what stands behind it');
{
  const r = spawnSync('npx', ['tsx', '-e', `import { policyCatalog } from './src/wrp-policy'; console.log(JSON.stringify(policyCatalog()));`], { encoding: 'utf8' });
  let k = [];
  try { k = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* shown below */ }
  const ids = k.map((p) => p.policyId);
  check('every named policy, the old alias not twice', JSON.stringify(ids) === JSON.stringify(['p2p-call', 'immobilien-mieterpruefung', 'beherbergung-meldeschein', 'behoerde-anliegen', 'pid-full-sandbox', 'kommune-buergerservice']), JSON.stringify(ids));
  check('each with its status', k.map((p) => p.status).join() === 'registered,sandbox-only,sandbox-only,sandbox-only,sandbox-only,template', k.map((p) => p.status).join());
  check('the PID test asks for one attribute, pid_all, and only it', JSON.stringify(k.find((p) => p.policyId === 'pid-full-sandbox')?.attributes) === '["pid_all"]', JSON.stringify(k.find((p) => p.policyId === 'pid-full-sandbox')));
  check('no other policy may ask for pid_all', k.filter((p) => p.attributes.includes('pid_all')).map((p) => p.policyId).join() === 'pid-full-sandbox', k.filter((p) => p.attributes.includes('pid_all')).map((p) => p.policyId).join());
  check('the guest registration asks for nationality, nothing else beyond the tenant check', JSON.stringify(k.find((p) => p.policyId === 'beherbergung-meldeschein')?.walletRequestable) === JSON.stringify(['given_name', 'family_name', 'birth_date', 'address', 'nationality']), JSON.stringify(k.find((p) => p.policyId === 'beherbergung-meldeschein')));
  check('the request to an authority asks exactly what the tenant check asks, in the same order', JSON.stringify(k.find((p) => p.policyId === 'behoerde-anliegen')?.attributes) === JSON.stringify(k.find((p) => p.policyId === 'immobilien-mieterpruefung')?.attributes), JSON.stringify(k.find((p) => p.policyId === 'behoerde-anliegen')));
  check('derived attributes are not offered as requestable', k.every((p) => !p.walletRequestable.includes('pseudonym_id')), JSON.stringify(k.map((p) => p.walletRequestable)));
  check('independent of the active policy', (() => {
    const r2 = spawnSync('npx', ['tsx', '-e', `import { policyCatalog } from './src/wrp-policy'; console.log(JSON.stringify(policyCatalog()));`], { env: { ...process.env, EUDI_WRP_POLICY: 'immobilien-mieterpruefung', EUDI_WRP_NARROW: 'given_name,family_name' }, encoding: 'utf8' });
    return (r2.stdout || '').trim().split('\n').pop() === (r.stdout || '').trim().split('\n').pop();
  })(), 'differs');
}

console.log('\nNormalisation: mdoc and SD-JWT yield the same result');
const norm = spawnSync('npx', ['tsx', '-e', `
  import { normalizeClaims } from './src/credential-profiles';
  const wrap = (v) => ({ status: 'completed', credentials: [{ values: [v] }] });
  const mdoc = wrap({ given_name:'Erika', family_name:'M', birth_date:'1984-01-26', age_over_18:true, nationality:['DE'],
    resident_street:'Musterstr. 1', resident_postal_code:'10115', resident_city:'Berlin', resident_country:'DE' });
  const sdjwt = wrap({ given_name:'Erika', family_name:'M', birthdate:'1984-01-26', age_equal_or_over:{'18':true}, nationalities:['DE'],
    address:{ street_address:'Musterstr. 1', locality:'Berlin', postal_code:'10115', country:'DE' } });
  console.log(JSON.stringify({ mdoc: normalizeClaims(mdoc), sdjwt: normalizeClaims(sdjwt) }));
`], { env: { ...process.env, EUDI_WRP_POLICY: 'beherbergung-meldeschein' }, encoding: 'utf8' });
let n = {};
try { n = JSON.parse((norm.stdout || '').trim().split('\n').pop()); } catch { /* unten sichtbar */ }
check('beide Formate liefern dieselben Schlüssel',
  JSON.stringify(Object.keys(n.mdoc || {}).sort()) === JSON.stringify(Object.keys(n.sdjwt || {}).sort()),
  `${JSON.stringify(n.mdoc)} vs ${JSON.stringify(n.sdjwt)}`);
check('Geburtsdatum kommt aus BEIDEN durch',
  n.mdoc?.birth_date === '1984-01-26' && n.sdjwt?.birth_date === '1984-01-26',
  `${n.mdoc?.birth_date} / ${n.sdjwt?.birth_date}`);
check('Staatsangehörigkeit kommt aus BEIDEN durch (mdoc nationality, SD-JWT nationalities)',
  JSON.stringify(n.mdoc?.nationality) === '["DE"]' && JSON.stringify(n.sdjwt?.nationality) === '["DE"]',
  `${JSON.stringify(n.mdoc?.nationality)} / ${JSON.stringify(n.sdjwt?.nationality)}`);
check('Anschrift kommt aus BEIDEN durch, in gleicher Form',
  JSON.stringify(n.mdoc?.address) === JSON.stringify(n.sdjwt?.address) && !!n.mdoc?.address,
  `${JSON.stringify(n.mdoc?.address)} vs ${JSON.stringify(n.sdjwt?.address)}`);

console.log('\nThe wallet is asked for nationality under its name in each format');
{
  const r = spawnSync('npx', ['tsx', '-e', `
    import { buildDcql, selectedProfiles } from './src/credential-profiles';
    console.log(JSON.stringify(buildDcql(selectedProfiles(), ['given_name', 'nationality'])));
  `], { env: { ...process.env, EUDI_WRP_POLICY: 'beherbergung-meldeschein', EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt' }, encoding: 'utf8' });
  const q = (r.stdout || '').trim().split('\n').pop();
  check('mdoc: [doctype, "nationality"] · SD-JWT: ["nationalities"]', q.includes('["eu.europa.ec.eudi.pid.1","nationality"]') && q.includes('["nationalities"]'), q.slice(0, 400));
}

console.log('\nThe mdoc age claim is asked for in the namespace that carries it');
{
  const ask = (env) => {
    const r = spawnSync('npx', ['tsx', '-e', `
      import { buildDcql, selectedProfiles, permittedPidClaimPaths } from './src/credential-profiles';
      console.log(JSON.stringify({ q: buildDcql(selectedProfiles(), ['given_name', 'age_over_18']), p: [...permittedPidClaimPaths()] }));
    `], { env: { ...process.env, EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt', ...env }, encoding: 'utf8' });
    try { return JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { return { _err: r.stderr }; }
  };
  const mdocPaths = (o) => JSON.stringify(o.q?.credentials?.find((c) => c.format === 'mso_mdoc')?.claims?.map((c) => c.path));
  const de = ask({});
  check('default: age_over_18 under eu.europa.ec.eudi.pid.de.1, given_name under the doctype',
    mdocPaths(de) === JSON.stringify([['eu.europa.ec.eudi.pid.1', 'given_name'], ['eu.europa.ec.eudi.pid.de.1', 'age_over_18']]),
    mdocPaths(de) ?? de._err);
  check('the egress allow-list follows the same path, and not the old one',
    de.p?.includes('["eu.europa.ec.eudi.pid.de.1","age_over_18"]') && !de.p?.includes('["eu.europa.ec.eudi.pid.1","age_over_18"]'),
    JSON.stringify(de.p));
  check('SD-JWT is unchanged: ["age_equal_or_over","18"]',
    JSON.stringify(de.q?.credentials?.find((c) => c.format === 'dc+sd-jwt')?.claims?.map((c) => c.path)) === JSON.stringify([['given_name'], ['age_equal_or_over', '18']]),
    JSON.stringify(de.q));
  const arf = ask({ PID_MDOC_AGE_NAMESPACE: 'eu.europa.ec.eudi.pid.1' });
  check('PID_MDOC_AGE_NAMESPACE set to the doctype: the ARF path',
    mdocPaths(arf) === JSON.stringify([['eu.europa.ec.eudi.pid.1', 'given_name'], ['eu.europa.ec.eudi.pid.1', 'age_over_18']]),
    mdocPaths(arf) ?? arf._err);
  const bad = ask({ PID_MDOC_AGE_NAMESPACE: 'eu europa' });
  check('a malformed namespace stops the process', !bad.q && /PID_MDOC_AGE_NAMESPACE/.test(bad._err || ''), JSON.stringify(bad).slice(0, 300));
}

console.log('\nThe PID test policy asks for every attribute, in the order a certificate lists them');
{
  // Written out from the German PID rulebook 1.0.1, not from the code: the order is what a
  // registration certificate authorizes, so a change here means a new certificate.
  const EU = 'eu.europa.ec.eudi.pid.1', DE = 'eu.europa.ec.eudi.pid.de.1';
  const AGES = ['12', '13', '14', '16', '18', '21', '65'];
  const wantMdoc = [
    ...['family_name', 'given_name', 'birth_date', 'place_of_birth', 'nationality', 'resident_street', 'resident_postal_code',
      'resident_city', 'resident_state', 'resident_country', 'issuing_authority', 'issuing_country'].map((k) => [EU, k]),
    [DE, 'birth_name'], [DE, 'source_document_type'], ...AGES.map((a) => [DE, `age_over_${a}`]), [DE, 'academic_title'], [DE, 'raw_eid_birth_date'],
  ];
  const wantSdJwt = [
    ['family_name'], ['given_name'], ['birthdate'], ['place_of_birth', 'locality'], ['nationalities'],
    ['address', 'street_address'], ['address', 'postal_code'], ['address', 'locality'], ['address', 'region'], ['address', 'country'],
    ['issuing_authority'], ['issuing_country'], ['birth_name'], ['source_document_type'],
    ...AGES.map((a) => ['age_equal_or_over', a]), ['title'], ['raw_eid_birth_date'],
  ];
  const r = spawnSync('npx', ['tsx', '-e', `
    import { buildDcql, selectedProfiles, permittedPidClaimPaths } from './src/credential-profiles';
    import { WALLET_REQUESTABLE } from './src/wrp-policy';
    console.log(JSON.stringify({ q: buildDcql(selectedProfiles(), [...WALLET_REQUESTABLE]), p: [...permittedPidClaimPaths()] }));
  `], { env: { ...process.env, EUDI_WRP_POLICY: 'pid-full-sandbox', EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt' }, encoding: 'utf8' });
  let o = {};
  try { o = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* shown below */ }
  const paths = (f) => JSON.stringify(o.q?.credentials?.find((c) => c.format === f)?.claims?.map((c) => c.path));
  check('mdoc: 23 elements, the national ones in eu.europa.ec.eudi.pid.de.1', paths('mso_mdoc') === JSON.stringify(wantMdoc), paths('mso_mdoc') ?? r.stderr);
  check('SD-JWT: 23 paths, address and age groups nested', paths('dc+sd-jwt') === JSON.stringify(wantSdJwt), paths('dc+sd-jwt') ?? r.stderr);
  check('the egress allow-list carries every one of them', [...wantMdoc, ...wantSdJwt].every((w) => o.p?.includes(JSON.stringify(w))), JSON.stringify(o.p));
  const def = spawnSync('npx', ['tsx', '-e', `
    import { permittedPidClaimPaths } from './src/credential-profiles';
    console.log(JSON.stringify([...permittedPidClaimPaths()]));
  `], { encoding: 'utf8' });
  check('under the default policy, none of the extra paths is permitted',
    !/birth_name|place_of_birth|raw_eid_birth_date|age_over_65/.test((def.stdout || '').trim().split('\n').pop()), def.stdout);
}

console.log('\nThe PID test policy goes out as SD-JWT VC only (mdoc allows at most two age_over_NN)');
{
  const run = (env, code) => {
    const r = spawnSync('npx', ['tsx', '-e', code], { env: { ...process.env, ...env }, encoding: 'utf8' });
    try { return JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { return { error: r.stderr || r.stdout }; }
  };
  const both = { EUDI_WRP_POLICY: 'pid-full-sandbox', EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt' };
  const o = run(both, `
    import { buildDcql, profilesFor, selectedProfiles } from './src/credential-profiles';
    import { uncoveredCredentials } from './src/registration-cert';
    const q = buildDcql(profilesFor(['pid_all']), ['pid_all']);
    // A certificate that lists the claim set in both formats, as one for this policy does.
    const cert = { credentials: buildDcql(selectedProfiles(), ['pid_all']).credentials };
    console.log(JSON.stringify({ ids: profilesFor(['pid_all']).map((p) => p.id), formats: q.credentials.map((c) => c.format),
      sets: q.credential_sets ?? null, claims: q.credentials[0]?.claims.length, uncovered: uncoveredCredentials(q, cert) }));
  `);
  check('pid_all: only the SD-JWT profile', JSON.stringify(o.ids) === '["pid_sdjwt"]', JSON.stringify(o));
  check('one credential query, dc+sd-jwt, no alternatives', JSON.stringify(o.formats) === '["dc+sd-jwt"]' && o.sets === null, JSON.stringify(o));
  check('all 23 SD-JWT paths', o.claims === 23, JSON.stringify(o));
  check('covered by a certificate that lists both formats', Array.isArray(o.uncovered) && o.uncovered.length === 0, JSON.stringify(o));
  const mdocOnly = run({ EUDI_WRP_POLICY: 'pid-full-sandbox', EUDI_CREDENTIAL_PROFILES: 'pid_mdoc' }, `
    import { profilesFor } from './src/credential-profiles';
    console.log(JSON.stringify(profilesFor(['pid_all']).map((p) => p.id)));
  `);
  check('SD-JWT even when only mdoc is configured', JSON.stringify(mdocOnly) === '["pid_sdjwt"]', JSON.stringify(mdocOnly));
  const other = run({ EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt' }, `
    import { profilesFor } from './src/credential-profiles';
    console.log(JSON.stringify(profilesFor(['given_name', 'family_name', 'age_over_18']).map((p) => p.id)));
  `);
  check('every other request: the configured profiles, unchanged', JSON.stringify(other) === '["pid_mdoc","pid_sdjwt"]', JSON.stringify(other));
}

console.log('\nThe PID test policy: both formats read into the same object, empty kept, the rest dropped');
{
  const r = spawnSync('npx', ['tsx', '-e', `
    import { normalizeClaims } from './src/credential-profiles';
    const wrap = (v) => ({ status: 'completed', credentials: [{ values: [v] }] });
    const mdoc = wrap({ family_name:'MUSTERMANN', given_name:'ERIKA', birth_date:'1984-01-26', place_of_birth:{ locality:'BERLIN' },
      nationality:['DE'], resident_street:'HEIDESTRASSE 17', resident_postal_code:'51147', resident_city:'KÖLN', resident_state:'',
      resident_country:'DE', issuing_authority:'BMDS', issuing_country:'DE', birth_name:'GABLER', source_document_type:'ID',
      age_over_12:true, age_over_13:true, age_over_14:true, age_over_16:true, age_over_18:true, age_over_21:true, age_over_65:false,
      academic_title:'', raw_eid_birth_date:'1984-01-26', portrait:'x', sex:1 });
    const sdjwt = wrap({ family_name:'MUSTERMANN', given_name:'ERIKA', birthdate:'1984-01-26', place_of_birth:{ locality:'BERLIN' },
      nationalities:['DE'], address:{ street_address:'HEIDESTRASSE 17', postal_code:'51147', locality:'KÖLN', region:'', country:'DE' },
      issuing_authority:'BMDS', issuing_country:'DE', birth_name:'GABLER', source_document_type:'ID',
      age_equal_or_over:{ '12':true, '13':true, '14':true, '16':true, '18':true, '21':true, '65':false },
      title:'', raw_eid_birth_date:'1984-01-26', portrait:'x', sex:1 });
    console.log(JSON.stringify({ mdoc: normalizeClaims(mdoc), sdjwt: normalizeClaims(sdjwt) }));
  `], { env: { ...process.env, EUDI_WRP_POLICY: 'pid-full-sandbox' }, encoding: 'utf8' });
  let o = {};
  try { o = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* shown below */ }
  check('only pid_all is kept', JSON.stringify(Object.keys(o.mdoc || {})) === '["pid_all"]' && JSON.stringify(Object.keys(o.sdjwt || {})) === '["pid_all"]', JSON.stringify(o).slice(0, 300) || r.stderr);
  check('mdoc and SD-JWT give the same object', !!o.mdoc?.pid_all && JSON.stringify(o.mdoc.pid_all) === JSON.stringify(o.sdjwt?.pid_all), `${JSON.stringify(o.mdoc?.pid_all)} vs ${JSON.stringify(o.sdjwt?.pid_all)}`);
  const a = o.sdjwt?.pid_all || {};
  check('23 keys, under their mdoc names', Object.keys(a).length === 23 && a.birth_date === '1984-01-26' && a.resident_city === 'KÖLN' && a.academic_title === '', JSON.stringify(a));
  check('place of birth as its locality', a.place_of_birth === 'BERLIN', JSON.stringify(a.place_of_birth));
  check('an empty string stays empty, a false stays false', a.resident_state === '' && a.age_over_65 === false, JSON.stringify(a));
  check('what the PID does not carry is not copied', !('portrait' in a) && !('sex' in a), JSON.stringify(a));
  const other = spawnSync('npx', ['tsx', '-e', `
    import { normalizeClaims } from './src/credential-profiles';
    console.log(JSON.stringify(normalizeClaims({ status: 'completed', credentials: [{ values: [{ given_name:'ERIKA', birth_name:'GABLER', place_of_birth:{ locality:'BERLIN' } }] }] })));
  `], { encoding: 'utf8' });
  check('under the default policy, the extra claims are dropped', (other.stdout || '').trim().split('\n').pop() === '{"given_name":"ERIKA"}', other.stdout);
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
