// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A registrar for tests: a CA and a signing certificate made on the spot, and certificates signed
 * with them. The code under test pins the real registrars in source (src/registrar-cas.ts) and has,
 * on purpose, no variable to add one — so a test process adds this CA from inside, by loading
 * `preload` before anything else: `node --require <preload> …`.
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

export function makeRegistrar({ environment = 'live', curve = 'prime256v1' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'registrar-'));
  const f = (n) => path.join(dir, n);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' });
  const key = (name, c) => openssl('ecparam', '-name', c, '-genkey', '-noout', '-out', f(name));
  key('ca.key', 'secp384r1');
  openssl('req', '-x509', '-new', '-key', f('ca.key'), '-sha384', '-days', '30', '-subj', '/O=Test/CN=Test registrar CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', f('ca.pem'));
  key('signer.key', curve);
  openssl('req', '-new', '-key', f('signer.key'), '-subj', '/O=Test/CN=Test registration signer', '-out', f('signer.csr'));
  writeFileSync(f('ext'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nauthorityKeyIdentifier=keyid\n');
  openssl('x509', '-req', '-in', f('signer.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-days', '20',
    '-sha384', '-extfile', f('ext'), '-out', f('signer.pem'));

  const preload = f('preload.cjs');
  const ca = readFileSync(f('ca.pem'), 'utf8');
  writeFileSync(preload, `require(${JSON.stringify(createRequire(import.meta.url).resolve('tsx/cjs'))});\nrequire(${JSON.stringify(path.resolve('src/registrar-cas.ts'))})`
    + `.REGISTRAR_CAS.push(${JSON.stringify({ environment, pem: ca })});\n`);

  const x5c = (file) => new X509Certificate(readFileSync(f(file))).raw.toString('base64');
  /** A signed registration certificate. `header` and `signWith` break it on purpose. */
  function issue(payload, { header = {}, signWith = 'signer.key', cert = 'signer.pem' } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const alg = curve === 'secp384r1' ? 'ES384' : 'ES256';
    const head = b64({ alg, typ: 'rc-wrp+jwt', x5c: [x5c(cert)], ...header });
    const data = `${head}.${b64({ iat: now, exp: now + 90 * 86400, ...payload })}`;
    const signature = sign(alg === 'ES384' ? 'sha384' : 'sha256', Buffer.from(data),
      { key: createPrivateKey(readFileSync(f(signWith))), dsaEncoding: 'ieee-p1363' });
    return `${data}.${signature.toString('base64url')}`;
  }
  return { issue, preload };
}

const MDOC = 'eu.europa.ec.eudi.pid.1';
const mdoc = (...keys) => ({ format: 'mso_mdoc', meta: { doctype_value: MDOC }, claim: keys.map((k) => ({ path: [MDOC, k] })) });
const sdjwt = (...paths) => ({ format: 'dc+sd-jwt', meta: { vct_values: ['urn:eudi:pid:de:1'] }, claim: paths.map((p) => ({ path: [].concat(p) })) });
export const entries = { mdoc, sdjwt };
