// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The policy `own-registration` — purpose and attributes out of the registration certificate.
 *
 * The one property everything hangs on: only a REGISTRAR can widen what a wallet is asked. So most
 * of this file tries to get in without one. The rest pins down that a registered set is asked as a
 * whole or not at all, and that a request is never completed to a larger set.
 *
 * Usage: npm run test:ownregistration
 */
import { spawn, spawnSync } from 'node:child_process';
import { entries, makeRegistrar } from './fixtures/registrar.mjs';

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}
const { mdoc, sdjwt } = entries;
const registrar = makeRegistrar();
const stranger = makeRegistrar();
const PURPOSE = [{ lang: 'de', value: 'Prüfung vor der Schlüsselübergabe' }, { lang: 'en', value: 'Check before handing over keys' }];
// Written in an order that is not this code's own.
const FULL = sdjwt('birthdate', 'family_name', 'given_name');
const NAMES = [mdoc('given_name', 'family_name'), sdjwt('given_name', 'family_name')];
const good = registrar.issue({ purpose: PURPOSE, credentials: [FULL, ...NAMES] });

const base = { EUDI_WRP_POLICY: 'own-registration', EUDI_REGISTRATION_CERT: '', EUDI_REGISTRATION_CERT_FILE: '', EUDI_WRP_NARROW: '', EUDI_WRP_STRICT: '' };
/** Run `code` in a process that accepts the test registrar; its `out(…)` is the result. */
function run(cert, code, env = {}, preload = registrar.preload) {
  const r = spawnSync('node', ['--require', preload, '-e', `const out = (x) => console.log('OUT' + JSON.stringify(x));\n${code}`], {
    encoding: 'utf8', env: { ...process.env, ...base, EUDI_REGISTRATION_CERT: cert, ...env },
  });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT'));
  return { status: r.status, err: `${r.stderr}`, value: line ? JSON.parse(line.slice(3)) : undefined };
}
const START = "const p = require('./src/wrp-policy.ts'); p.assertPolicyOrExit(); p.assertNarrowOrExit(); out(p.policyDescriptor());";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('1. purpose and attributes come from the certificate');
{
  const { value: d, err } = run(good, START);
  check('accepted', !!d, err);
  check('purpose, German first, every language published', d?.purposeText === PURPOSE[0].value && d?.purposeTexts?.en === PURPOSE[1].value, d);
  check('attributes are what the entries add up to', same(d?.allowedAttributes, ['given_name', 'family_name', 'birth_date']), d?.allowedAttributes);
  check('the sets, not the attributes, are what may be asked', same(d?.registeredSelections, [['given_name', 'family_name', 'birth_date'], ['given_name', 'family_name']]), d?.registeredSelections);
  check('says who defined it', d?.definedBy === 'registration-certificate' && d?.status === 'registered', d);
  check('a room starts with the names alone, both ways', same(d?.defaultSelection, { request: ['given_name', 'family_name'], disclose: ['given_name', 'family_name'] }), d?.defaultSelection);

  const one = run(registrar.issue({ purpose: PURPOSE, credentials: [FULL] }), START).value;
  check('one entry is enough; the host shows nothing by default', one?.defaultSelection.disclose.length === 0 && one?.defaultSelection.request.length === 3, one?.defaultSelection);

  const std = run('', "out(require('./src/wrp-policy.ts').policyDescriptor())", { EUDI_WRP_POLICY: '' }).value;
  check('the default policy knows no sets and stays as it was', std?.registeredSelections === null && std?.definedBy === 'source' && same(std?.defaultSelection, { request: ['family_name'], disclose: ['family_name'] }), std);
}

console.log('2. nobody but a registrar');
{
  const refused = (name, cert, reason, opts) => {
    const r = run(cert, START, opts?.env, opts?.preload);
    check(name, r.status === 1 && !r.value && reason.test(r.err), r.err.slice(0, 300) || r);
  };
  const now = Math.floor(Date.now() / 1000);
  const body = { purpose: PURPOSE, credentials: [FULL] };
  refused('no certificate at all', '', /no certificate configured/);
  refused('signed by another CA', stranger.issue(body), /not signed by a registrar/);
  refused('the real list does not know the test registrar', good, /not signed by a registrar/, { preload: 'tsx/cjs' });
  const [h, , s] = good.split('.');
  refused('content exchanged after signing', `${h}.${Buffer.from(JSON.stringify({ iat: now, exp: now + 999, ...body, credentials: [sdjwt('address')] })).toString('base64url')}.${s}`, /signature does not match/);
  refused('the registrar\'s certificate shown, another key used', registrar.issue(body, { signWith: 'ca.key' }), /signature does not match/);
  refused('signed with the CA itself', registrar.issue(body, { cert: 'ca.pem', signWith: 'ca.key' }), /CA certificate|does not fit/);
  refused('alg none', registrar.issue(body, { header: { alg: 'none' } }), /neither ES256 nor ES384/);
  refused('alg from the prototype', registrar.issue(body, { header: { alg: 'constructor' } }), /neither ES256 nor ES384/);
  refused('alg that does not fit the key', registrar.issue(body, { header: { alg: 'ES384' } }), /does not fit/);
  refused('another kind of token', registrar.issue(body, { header: { typ: 'JWT' } }), /typ is not/);
  refused('unknown critical header', registrar.issue(body, { header: { crit: ['x'], x: 1 } }), /critical/);
  refused('no signing certificate', registrar.issue(body, { header: { x5c: [] } }), /x5c/);
  refused('expired', registrar.issue({ ...body, iat: now, exp: now - 1 }), /expired/);
  refused('no expiry', registrar.issue({ ...body, exp: undefined }), /no issue or expiry date/);
  refused('issued before its signing certificate existed', registrar.issue({ ...body, iat: now - 90 * 86400 }), /outside the validity/);
  refused('no purpose', registrar.issue({ credentials: [FULL] }), /no purpose/);
  refused('nothing this service can ask', registrar.issue({ purpose: PURPOSE, credentials: [sdjwt('portrait')] }), /no set of PID attributes/);
}

console.log('3. entries');
{
  const mixed = registrar.issue({ purpose: PURPOSE, credentials: [
    FULL, sdjwt('given_name', 'portrait'), { ...FULL, meta: { vct_values: ['urn:example:other'] } }, { ...mdoc('given_name'), claim: undefined, claims: mdoc('given_name').claim },
  ] });
  const r = run(mixed, START);
  check('an entry with one unknown claim is left out as a whole, and named', same(r.value?.registeredSelections, [['given_name', 'family_name', 'birth_date'], ['given_name']]) && /entry 2 /.test(r.err) && /entry 3:/.test(r.err), { s: r.value?.registeredSelections, e: r.err });
  const text = run(registrar.issue({ purpose: [{ lang: 'de', value: `a\u0000\n  b${'x'.repeat(900)}` }], credentials: [FULL] }), START).value;
  check('the purpose is one bounded line of plain text', text?.purposeText.length === 500 && text?.purposeText.startsWith('a   b'), text?.purposeText.slice(0, 20));
  const sandbox = makeRegistrar({ environment: 'sandbox', curve: 'secp384r1' });
  const s = run(sandbox.issue({ purpose: PURPOSE, credentials: [FULL] }), START, {}, sandbox.preload);
  check('ES384; a sandbox certificate is labelled and warned about', s.value?.status === 'sandbox-only' && /SANDBOX/.test(s.err), s.err);
  const all = run(good, "const p=require('./src/pid-claims.ts'); out(p.FULL_PID.map((c)=>c.sdjwt))").value;
  const whole = run(registrar.issue({ purpose: PURPOSE, credentials: [sdjwt(...all)] }), START).value;
  check('the whole PID is one attribute', same(whole?.registeredSelections, [['pid_all']]), whole?.registeredSelections);
}

console.log('4. a request is a registered set, or less — never more');
{
  const PART = `const p = require('./src/wrp-policy.ts');
    const part = (a) => p.partitionAttributes(a); const strict = (a) => { try { return p.assertAllowedAttributes(a); } catch (e) { return e.code; } };
    out({ full: part(['birth_date','given_name','family_name']), less: part(['given_name','birth_date']), some: part(['given_name','family_name','address']), one: part(['family_name']), none: part([]),
      sFull: strict(['birth_date','given_name','family_name']), sOne: strict(['family_name']) });`;
  const v = run(good, PART).value;
  check('a registered set passes', same(v?.full, { allowed: ['given_name', 'family_name', 'birth_date'], rejected: [] }), v?.full);
  check('an unregistered pair becomes nothing, with the reason', v?.less.allowed.length === 0 && v?.less.rejected.length === 2 && v.less.rejected[0].includes('#not-registered-as-this-set'), v?.less);
  check('an attribute outside is dropped, the registered rest stays', same(v?.some.allowed, ['given_name', 'family_name']) && same(v?.some.rejected, ['address']), v?.some);
  check('the family name alone is not completed to both names', v?.one.allowed.length === 0, v?.one);
  check('nothing stays nothing', same(v?.none, { allowed: [], rejected: [] }), v?.none);
  check('strict: refused instead', Array.isArray(v?.sFull) && v?.sOne === 'policy_violation', v);

  const names = run(good, START, { EUDI_WRP_NARROW: 'given_name,family_name' });
  check('narrowing leaves the sets that fit', same(names.value?.registeredSelections, [['given_name', 'family_name']]), names.err);
  const bad = run(good, START, { EUDI_WRP_NARROW: 'given_name' });
  check('narrowing to what no entry lists: no start', bad.status === 1 && /lists no set/.test(bad.err), bad.err);
  const wider = run(good, START, { EUDI_WRP_NARROW: 'given_name,address' });
  check('narrowing cannot add', wider.status === 1 && /never widen/.test(wider.err), wider.err);
}

console.log('5. what goes out');
{
  const SEND = `
    const sent = []; let clock = 0; const real = Date.now; Date.now = () => real() + clock;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/api/oauth2/token')) return new Response(JSON.stringify({ access_token: 't' }), { status: 200 });
      if (init?.method === 'POST' && String(url).endsWith('/api/verifier/config')) { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); }
      return new Response('{}', { status: 404 });
    };
    const c = require('./src/credential-profiles.ts'), e = require('./src/eudiplo.ts'), P = require('./src/pid-claims.ts');
    const query = (a) => c.buildDcql(c.profilesFor(a), a);
    const send = async (id, q) => { try { await e.ensureVerifierConfig(id, q, 'pid'); return 'sent'; } catch (x) { return 'refused: ' + x.message; } };
    (async () => {
      const full = query(['given_name', 'family_name', 'birth_date']);
      const handmade = { credentials: [{ id: 'x', format: 'dc+sd-jwt', meta: { vct_values: [P.PID_VCT] }, claims: [{ path: ['birthdate'] }] }] };
      const r = { full, names: query(['family_name', 'given_name']).credentials.map((x) => x.format),
        a: await send('a', full), b: await send('b', handmade), c: await send('c', query(['family_name'])) };
      clock = 200 * 86400e3; r.d = await send('d', full); r.again = await send('a', full);
      out({ ...r, sent: sent.map((s) => !!s.registration_cert?.jwt) });
    })();`;
  const { value: v, err } = run(good, SEND, { EUDI_CREDENTIAL_PROFILES: 'pid_mdoc,pid_sdjwt', EUDIPLO_BASE_URL: 'http://verifier.test', EUDIPLO_CLIENT_ID: 'tenant', EUDIPLO_CLIENT_SECRET: 's' });
  check('only the format the certificate lists, in its order', same(v?.full.credentials.map((c) => [c.format, c.claims.map((x) => x.path[0])]), [['dc+sd-jwt', ['birthdate', 'family_name', 'given_name']]]), v?.full ?? err);
  check('both formats where it lists both', same(v?.names, ['mso_mdoc', 'dc+sd-jwt']), v?.names);
  check('the registered query goes out with the certificate', v?.a === 'sent' && same(v?.sent, [true]), v);
  check('a hand-made query for a permitted claim does not', /refused/.test(v?.b), v?.b);
  check('an unregistered set builds nothing to send', /refused/.test(v?.c), v?.c);
  check('once the certificate has expired nothing goes out, not even what was registered before', /expired/.test(v?.d) && /expired/.test(v?.again), v);
}

console.log('6. the server');
{
  const PORT = 4791;
  const app = spawn('node', ['--require', registrar.preload, 'src/server.ts'], {
    env: { ...process.env, ...base, EUDI_REGISTRATION_CERT: good, PORT: String(PORT), EUDI_VERIFIER: '', EUDIPLO_BASE_URL: 'http://127.0.0.1:9', EUDIPLO_CLIENT_ID: 'tenant', EUDIPLO_CLIENT_SECRET: 'secret-for-the-test' }, stdio: 'pipe',
  });
  let log = ''; app.stdout.on('data', (d) => log += d); app.stderr.on('data', (d) => log += d);
  let caps, menu;
  for (let i = 0; i < 100 && !caps; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { caps = await (await fetch(`http://127.0.0.1:${PORT}/capabilities`)).json(); menu = await (await fetch(`http://127.0.0.1:${PORT}/wrp-policies`)).json(); } catch { /* not up yet */ }
  }
  app.kill();
  check('publishes the registered purpose', caps?.policy?.policyId === 'own-registration' && caps.policy.purposeText === PURPOSE[0].value, log.slice(-600));
  check('the menu names the policy without listing it as a purpose', menu?.ownRegistration === 'own-registration' && !menu.policies.some((p) => p.policyId === 'own-registration'), menu);
  const list = (attrs) => spawnSync('npx', ['tsx', 'scripts/wrprc-credentials.mts', '--own', attrs], { encoding: 'utf8', env: { ...process.env, ...base, EUDI_WRP_POLICY: '' } });
  const planned = JSON.parse(list('birth_date,family_name,given_name').stdout || '[]');
  const d = run(registrar.issue({ purpose: PURPOSE, credentials: planned }), START).value;
  check('a certificate over the printed list yields the full set and the names', planned.length === 4 && same(d?.registeredSelections, [['given_name', 'family_name', 'birth_date'], ['given_name', 'family_name']]), planned);
  check('an unknown attribute is refused', list('given_name,portrait').status === 2);
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
