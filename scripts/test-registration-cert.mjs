// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Registration certificate (WRPRC) — the properties that fail on the phone, not here.
 *
 *   1. The coverage check mirrors EUDIPLO 8.0.2 (9.1 is looser, see src/registration-cert.ts): key order is irrelevant, claim order and
 *      `intent_to_retain` are not, DCQL-only fields (`id`, `trusted_authorities`) are ignored.
 *   2. `buildDcql` emits the same claims array for the same attribute set in any order —
 *      otherwise a certificate covers a room on Monday and not on Tuesday.
 *   3. Every entry `npm run wrprc:credentials` prints is exactly what `buildDcql` sends, so a
 *      certificate built from that list covers every room.
 *   4. A PID config the certificate does not cover is refused BEFORE it reaches EUDIPLO; a
 *      catalog config simply goes out without the certificate; a covered one carries it.
 *   5. Startup: absent = silent (EUDIPLO issues one), garbage or expired = fatal.
 *
 * Usage: npm run test:wrprc
 */
import { spawnSync } from 'node:child_process';

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail}`}`);
  if (!ok) failures++;
}
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwtFor = (payload) => `${b64({ alg: 'ES256', typ: 'rc-wrp+jwt' })}.${b64(payload)}.c2ln`;

function tsx(code, env = {}) {
  const r = spawnSync('npx', ['tsx', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, EUDI_REGISTRATION_CERT: '', EUDI_REGISTRATION_CERT_FILE: '', ...env },
  });
  return { out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status };
}

console.log('1. coverage check');
{
  const r = tsx(`
    import { uncoveredCredentials } from './src/registration-cert';
    const mdoc = { format: 'mso_mdoc', meta: { doctype_value: 'pid' }, claims: [{ path: ['pid', 'given_name'], intent_to_retain: false }] };
    const q = (c) => ({ credentials: [{ id: 'a', trusted_authorities: [{ type: 'etsi_tl', values: [] }], ...c }] });
    const reordered = { meta: { doctype_value: 'pid' }, claims: [{ intent_to_retain: false, path: ['pid', 'given_name'] }], format: 'mso_mdoc' };
    console.log(JSON.stringify({
      same: uncoveredCredentials(q(mdoc), { credentials: [reordered] }).length,
      noRetainFlag: uncoveredCredentials(q(mdoc), { credentials: [{ ...mdoc, claims: [{ path: ['pid', 'given_name'] }] }] }).length,
      none: uncoveredCredentials(q(mdoc), {}).length,
      empty: uncoveredCredentials({ credentials: [] }, {}).length,
    }));`);
  let j = {};
  try { j = JSON.parse(r.out); } catch {}
  check('key order irrelevant, DCQL-only fields ignored', j.same === 0, r.out || r.err);
  check('a missing intent_to_retain still matches (EUDIPLO 9 and 10 compare paths; Hub certificates carry no flag)', j.noRetainFlag === 0, r.out);
  check('no credentials claim covers nothing', j.none === 1, r.out);
  check('an empty query needs no coverage', j.empty === 0, r.out);
}

console.log('2. canonical claim order');
{
  const r = tsx(`
    import { buildDcql, selectedProfiles } from './src/credential-profiles';
    const p = selectedProfiles();
    const a = JSON.stringify(buildDcql(p, ['given_name', 'family_name', 'age_over_18']));
    const b = JSON.stringify(buildDcql(p, ['age_over_18', 'family_name', 'given_name']));
    console.log(a === b ? 'same' : 'different');`);
  check('same attribute set → same bytes', r.out === 'same', r.out || r.err);
}

console.log('3. helper output covers what is sent');
{
  const list = spawnSync('npx', ['tsx', 'scripts/wrprc-credentials.mts'], { encoding: 'utf8', env: { ...process.env, EUDI_REGISTRATION_CERT: '', EUDI_REGISTRATION_CERT_FILE: '' } });
  let entries = [];
  try { entries = JSON.parse(list.stdout); } catch {}
  check('helper prints entries', entries.length > 0, list.stderr);
  const cert = jwtFor({ credentials: entries, exp: Math.floor(Date.now() / 1000) + 86400 * 365 });
  const again = spawnSync('npx', ['tsx', 'scripts/wrprc-credentials.mts', '--check'], { encoding: 'utf8', env: { ...process.env, EUDI_REGISTRATION_CERT: cert, EUDI_REGISTRATION_CERT_FILE: '' } });
  check('a certificate built from that list covers all of it', again.status === 0, again.stderr);
  const partial = jwtFor({ credentials: entries.slice(1) });
  const short = spawnSync('npx', ['tsx', 'scripts/wrprc-credentials.mts', '--check'], { encoding: 'utf8', env: { ...process.env, EUDI_REGISTRATION_CERT: partial, EUDI_REGISTRATION_CERT_FILE: '' } });
  check('one entry short → exit 1 and named', short.status === 1 && /missing:/.test(short.stderr), short.stderr);

  console.log('4. egress');
  const code = `
    import { ensureVerifierConfig } from './src/eudiplo';
    import { buildDcql, selectedProfiles } from './src/credential-profiles';
    (async () => {
    const bodies = [];
    // What EUDIPLO holds per config id (registration_cert), e.g. a certificate from the EUDI Hub.
    const stored = JSON.parse(process.env.STORED || '{}');
    let busy = Number(process.env.BUSY || 0), busyPatch = Number(process.env.BUSY_PATCH || 0);
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/api/oauth2/token')) return new Response(JSON.stringify({ access_token: 't' }), { status: 200 });
      if (String(url).endsWith('/api/verifier/config') && busy-- > 0) {
        if (process.env.BUSY_STATUS) return new Response('{}', { status: Number(process.env.BUSY_STATUS) });
        if (process.env.ARRIVES) stored.pid1 = JSON.parse(process.env.ARRIVES);
        return new Response(JSON.stringify({ code: 'CONFIG_WRITER_ACTIVE', operationId: 'op-1' }), { status: 409 });
      }
      // EUDIPLO 11: a config that exists is not saved again by a POST.
      if (String(url).endsWith('/api/verifier/config') && process.env.EXISTS) return new Response('{}', { status: 409 });
      if (String(url).endsWith('/api/verifier/config')) { bodies.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); }
      const prefix = 'http://verifier.test/api/verifier/config/';
      if (init?.method === 'PATCH') {
        if (busyPatch-- > 0) return new Response(JSON.stringify({ code: 'CONFIG_WRITER_ACTIVE', operationId: 'op-2' }), { status: 409 });
        if (process.env.FILE_MANAGED) return new Response('{}', { status: 409 });
        const fields = JSON.parse(init.body);
        bodies.push({ ...fields, id: decodeURIComponent(String(url).slice(prefix.length)), patched: true, idInBody: 'id' in fields });
        return new Response('{}', { status: 200 });
      }
      if (String(url).startsWith(prefix) && (!init?.method || init.method === 'GET')) {
        if (process.env.READ_FAILS) return new Response('{}', { status: 500 });
        const id = decodeURIComponent(String(url).slice(prefix.length));
        return stored[id] ? new Response(JSON.stringify({ id, registration_cert: stored[id] }), { status: 200 }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    };
    const res = {};
    try { await ensureVerifierConfig('pid1', buildDcql(selectedProfiles(), ['given_name', 'family_name']), 'pid'); res.pid = 'ok'; } catch (e) { res.pid = 'threw:' + e.message; }
    try { await ensureVerifierConfig('cat1', { credentials: [{ id: 'w', format: 'dc+sd-jwt', meta: { vct_values: ['x'] }, claims: [{ path: ['a'] }] }] }, 'catalog'); res.cat = 'ok'; } catch (e) { res.cat = 'threw:' + e.message; }
    res.bodies = bodies.map((b) => ({ id: b.id, cert: !!b.registration_cert?.jwt, jwt: b.registration_cert?.jwt, spec: b.registration_cert, access: b.accessKeyChainId, patched: b.patched, idInBody: b.idInBody, query: !!b.dcql_query }));
    console.log(JSON.stringify(res));
    })();`;
  const egressEnv = { EUDIPLO_BASE_URL: 'http://verifier.test', EUDIPLO_CLIENT_ID: 'tenant', EUDIPLO_CLIENT_SECRET: 's' };
  const covered = tsx(code, { ...egressEnv, EUDI_REGISTRATION_CERT: cert });
  let c = {};
  try { c = JSON.parse(covered.out.split('\n').pop()); } catch {}
  check('covered PID config carries the certificate', c.pid === 'ok' && c.bodies?.find((b) => b.id.startsWith('pid1_'))?.cert === true, covered.out || covered.err);
  check('uncovered catalog config goes out without it', c.cat === 'ok' && c.bodies?.find((b) => b.id.startsWith('cat1_'))?.cert === false, covered.out);
  const narrow = tsx(code, { ...egressEnv, EUDI_REGISTRATION_CERT: jwtFor({ credentials: [] }) });
  let n = {};
  try { n = JSON.parse(narrow.out.split('\n').pop()); } catch {}
  check('uncovered PID config is refused before EUDIPLO sees it', String(n.pid).startsWith('threw:') && !n.bodies?.some((b) => b.id.startsWith('pid1')), narrow.out || narrow.err);
  const none = tsx(code, egressEnv);
  let z = {};
  try { z = JSON.parse(none.out.split('\n').pop()); } catch {}
  const zp = z.bodies?.find((b) => b.id === 'pid1');
  check('without any certificate the PID config carries purpose only (for the EUDI Hub request)', z.pid === 'ok' && !zp?.cert && zp?.spec?.purpose?.[0]?.content?.length > 0 && !('body' in (zp?.spec ?? {})), none.out || none.err);
  check('…and the log names the config without a certificate', /pid1 has NO registration certificate/.test(none.err), none.err.slice(0, 300));
  check('…and a catalog config leaves the field out', z.bodies?.some((b) => b.id === 'cat1') && z.bodies.find((b) => b.id === 'cat1').spec === undefined, none.out);

  console.log('4a. certificate held by EUDIPLO (EUDI Hub)');
  const hub = cert;
  const kept = tsx(code, { ...egressEnv, STORED: JSON.stringify({ pid1: { jwt: hub, purpose: [{ lang: 'de', content: 'Hub' }], privacy_policy: 'https://example.org/p' } }) });
  let k = {};
  try { k = JSON.parse(kept.out.split('\n').pop()); } catch {}
  const kp = k.bodies?.find((b) => b.id === 'pid1');
  check('a stored certificate that covers the query is sent back unchanged (a save without it would delete it)', k.pid === 'ok' && kp?.jwt === hub && kp?.spec?.purpose?.[0]?.content === 'Hub' && kp?.spec?.privacy_policy === 'https://example.org/p', kept.out || kept.err);
  check('…and no warning', !/NO registration certificate/.test(kept.err), kept.err.slice(0, 300));
  const stale = tsx(code, { ...egressEnv, STORED: JSON.stringify({ pid1: { jwt: jwtFor({ credentials: [] }) }, cat1: { jwt: jwtFor({ credentials: [] }) } }) });
  let st = {};
  try { st = JSON.parse(stale.out.split('\n').pop()); } catch {}
  check('a stored certificate that no longer covers the PID query is refused, by name', String(st.pid).startsWith('threw:') && /EUDI Hub/.test(st.pid) && !st.bodies?.some((b) => b.id === 'pid1'), stale.out || stale.err);
  check('…for a catalog query it is removed (null), not kept unchecked', st.cat === 'ok' && st.bodies?.find((b) => b.id === 'cat1')?.spec === null, stale.out || stale.err);
  const unread = tsx(code, { ...egressEnv, READ_FAILS: '1' });
  let u = {};
  try { u = JSON.parse(unread.out.split('\n').pop()); } catch {}
  check('if the read-back fails, the config is saved without the field (EUDIPLO keeps what it holds)', u.pid === 'ok' && u.bodies?.find((b) => b.id === 'pid1')?.spec === undefined && /Could not read verifier config pid1 back \(HTTP 500\)/.test(unread.err), unread.out || unread.err);
  check('without an own certificate the config id is the shared one', z.bodies?.some((b) => b.id === 'pid1') && !z.bodies?.some((b) => b.access), none.out);

  console.log('4a1. another configuration change of the tenant is running');
  const saved = (env) => { const x = tsx(code, { ...egressEnv, ...env }); try { return { ...JSON.parse(x.out.split('\n').pop()), raw: x.out || x.err }; } catch { return { raw: x.out || x.err }; } };
  const busy = saved({ BUSY: '3' });
  check('it waits and saves then', busy.pid === 'ok' && busy.cat === 'ok' && busy.bodies?.length === 2, busy.raw);
  const arrives = saved({ BUSY: '1', ARRIVES: JSON.stringify({ jwt: hub }) });
  check('a certificate that arrives while it waits is kept', arrives.bodies?.find((b) => b.id === 'pid1')?.jwt === hub, arrives.raw);
  const between = saved({ BUSY: '2', BUSY_STATUS: '500' });
  check('a 500 in between is tried again', between.pid === 'ok' && between.bodies?.length === 2, between.raw);
  const broken = saved({ BUSY: '3', BUSY_STATUS: '500' });
  check('…but not for ever', /threw:.*500/.test(broken.pid), broken.raw);
  const stuck = saved({ BUSY: '1000' });
  check('a lock that stays: gives up and names the operation, not "file-managed"', /threw:.*interrupted \(operation op-1\)/.test(stuck.pid) && !/file-managed/.test(stuck.pid), stuck.raw);
  const other = saved({ BUSY: '1', BUSY_STATUS: '409', FILE_MANAGED: '1' });
  check('any other 409 is still said to be file-managed, at once', /threw:.*file-managed/.test(other.pid), other.raw);
  console.log('4a2. a config that exists (EUDIPLO 11 answers the POST with 409)');
  const exists = tsx(code, { ...egressEnv, EXISTS: '1', STORED: JSON.stringify({ pid1: { jwt: hub } }) });
  let ex = {};
  try { ex = JSON.parse(exists.out.split('\n').pop()); } catch {}
  const ep = ex.bodies?.find((b) => b.id === 'pid1');
  check('it is updated instead, query and certificate included', ex.pid === 'ok' && ex.cat === 'ok' && ep?.patched && ep?.query && ep?.jwt === hub, exists.out || exists.err);
  check('…and the update carries no id of its own', ep?.idInBody === false, exists.out);
  const busyUpdate = saved({ EXISTS: '1', BUSY_PATCH: '2' });
  check('the update waits for another change as well', busyUpdate.pid === 'ok' && busyUpdate.bodies?.length === 2 && busyUpdate.bodies.every((b) => b.patched), busyUpdate.raw);
  const managed = tsx(code, { ...egressEnv, EXISTS: '1', FILE_MANAGED: '1' });
  let fm = {};
  try { fm = JSON.parse(managed.out.split('\n').pop()); } catch {}
  check('refused there too: said to be file-managed, not taken for saved', /threw:.*file-managed/.test(fm.pid), managed.out || managed.err);

  console.log('4b. access certificate per instance');
  const own = tsx(code, { ...egressEnv, EUDIPLO_ACCESS_KEY_CHAIN_ID: 'hub-sandbox' });
  let o = {};
  try { o = JSON.parse(own.out.split('\n').pop()); } catch {}
  const op = o.bodies?.find((b) => b.id.startsWith('pid1_'));
  check('EUDIPLO_ACCESS_KEY_CHAIN_ID goes into the config', op?.access === 'hub-sandbox' && o.bodies?.every((b) => b.access === 'hub-sandbox'), own.out || own.err);
  check('…under an id of its own, so instances signing differently do not overwrite each other', !!op && !o.bodies?.some((b) => b.id === 'pid1'), own.out);
  const bad = tsx(code, { ...egressEnv, EUDIPLO_ACCESS_KEY_CHAIN_ID: 'no spaces allowed' });
  let x = {};
  try { x = JSON.parse(bad.out.split('\n').pop()); } catch {}
  check('an invalid key chain id is refused', String(x.pid).startsWith('threw:'), bad.out || bad.err);

  // statusCheckMode: omitted by default, sent on every config when set, dropped when invalid.
  const modeCode = code.replace("res.bodies = bodies.map((b) => ({ id: b.id, cert: !!b.registration_cert?.jwt, jwt: b.registration_cert?.jwt, spec: b.registration_cert, access: b.accessKeyChainId, patched: b.patched, idInBody: b.idInBody, query: !!b.dcql_query }));",
    "res.modes = bodies.map((b) => b.statusCheckMode ?? null);");
  const modes = (env) => { const r = tsx(modeCode, { ...egressEnv, ...env }); try { return JSON.parse(r.out.split('\n').pop()).modes; } catch { return r.out || r.err; } };
  check('statusCheckMode is omitted by default', JSON.stringify(modes({})) === '[null,null]', JSON.stringify(modes({})));
  check('EUDI_STATUS_CHECK_MODE goes out on every config', JSON.stringify(modes({ EUDI_STATUS_CHECK_MODE: 'best_effort' })) === '["best_effort","best_effort"]', JSON.stringify(modes({ EUDI_STATUS_CHECK_MODE: 'best_effort' })));
  check('an invalid value is not sent', JSON.stringify(modes({ EUDI_STATUS_CHECK_MODE: 'lenient' })) === '[null,null]', JSON.stringify(modes({ EUDI_STATUS_CHECK_MODE: 'lenient' })));
}

console.log('5. startup');
{
  const code = `
    import { collectConfigProblems } from './src/core/startup-checks';
    const env = { EUDIPLO_BASE_URL: 'https://v.example.net', EUDIPLO_CLIENT_ID: 'tenant-x', EUDIPLO_CLIENT_SECRET: 'real-secret-123', ...JSON.parse(process.env.CASE) };
    const p = collectConfigProblems({ env }).filter((x) => x.variable.startsWith('EUDI_REGISTRATION_CERT'));
    console.log(JSON.stringify(p.map((x) => x.fatal)));`;
  const run = (c) => { const r = tsx(code, { CASE: JSON.stringify(c) }); try { return JSON.parse(r.out.split('\n').pop()); } catch { return r.out || r.err; } };
  const now = Math.floor(Date.now() / 1000);
  check('absent → silent (the certificate EUDIPLO holds is used)', JSON.stringify(run({})) === '[]', JSON.stringify(run({})));
  check('garbage → fatal', JSON.stringify(run({ EUDI_REGISTRATION_CERT: 'nope' })) === '[true]', JSON.stringify(run({ EUDI_REGISTRATION_CERT: 'nope' })));
  check('expired → fatal', JSON.stringify(run({ EUDI_REGISTRATION_CERT: jwtFor({ exp: now - 10 }) })) === '[true]', '');
  check('expiring soon → warning', JSON.stringify(run({ EUDI_REGISTRATION_CERT: jwtFor({ exp: now + 86400 * 5 }) })) === '[false]', '');
  check('valid → silent', JSON.stringify(run({ EUDI_REGISTRATION_CERT: jwtFor({ exp: now + 86400 * 365 }) })) === '[]', '');

  const modeStartup = code.replace("x.variable.startsWith('EUDI_REGISTRATION_CERT')", "x.variable === 'EUDI_STATUS_CHECK_MODE'");
  const runMode = (c) => { const r = tsx(modeStartup, { CASE: JSON.stringify(c) }); try { return JSON.stringify(JSON.parse(r.out.split('\n').pop())); } catch { return r.out || r.err; } };
  check('status mode unset or strict → silent', runMode({}) === '[]' && runMode({ EUDI_STATUS_CHECK_MODE: 'strict' }) === '[]', runMode({}));
  check('status mode relaxed → warning', runMode({ EUDI_STATUS_CHECK_MODE: 'best_effort' }) === '[false]' && runMode({ EUDI_STATUS_CHECK_MODE: 'disabled' }) === '[false]', runMode({ EUDI_STATUS_CHECK_MODE: 'best_effort' }));
  check('status mode invalid → fatal', runMode({ EUDI_STATUS_CHECK_MODE: 'lenient' }) === '[true]', runMode({ EUDI_STATUS_CHECK_MODE: 'lenient' }));
}

console.log('6. running past the expiry (2026-11-05)');
{
  const now = Math.floor(Date.now() / 1000);
  const r = tsx(`
    import { registrationCert } from './src/registration-cert';
    const before = registrationCert(Date.now()) !== null;
    const after = registrationCert(Date.now() + 2 * 3600_000);
    console.log(JSON.stringify({ before, after: after !== null }));`, { EUDI_REGISTRATION_CERT: jwtFor({ exp: now + 3600 }) });
  let o = {}; try { o = JSON.parse(r.out.split('\n').pop()); } catch {}
  check('valid now: sent', o.before === true, r.out || r.err);
  check('an hour after it ran out: no longer sent', o.after === false, r.out || r.err);
  check('and the log says so', /expired .* no longer sent/.test(r.err), r.err.slice(0, 200));
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall registration-certificate checks passed');
