// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The tab's host sign-in (src/host-session.ts), on its own: what admits and what does not.
 * The end-to-end flow — sign-in, token, presentation for the call — is in test-host-login.mjs;
 * this covers what is awkward there: expiry, and a name taken off the list while a token lives.
 *
 * Usage: npm run test:hostsession
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`);
  if (!ok) failures++;
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-session-'));
const file = path.join(dir, 'hosts.json');
const write = (hosts) => {
  fs.writeFileSync(file, JSON.stringify({ hosts }));
  // The list is re-read when mtime or size change; make sure a rewrite within the same
  // millisecond still counts as a change.
  const t = new Date(Date.now() + Math.floor(Math.random() * 100000));
  fs.utimesSync(file, t, t);
};
write([{ familyName: 'Mustermann', givenName: 'Erika' }, { familyName: 'Schmidt', givenName: 'Hans-Peter' }]);
process.env.EUDI_HOST_FILE = file;
delete process.env.EUDI_HOST_ALLOWLIST;

const { mintHostSession, hostSessionAdmits, hostSessionEntry, HOST_SESSION_TTL_S } = await import('../src/host-session.ts');

try {
  console.log('\nA token for a listed person');
  const tok = mintHostSession('Mustermann', 'Erika');
  check('admits its holder', hostSessionAdmits(tok));
  check('the same person written differently is the same person', hostSessionAdmits(mintHostSession('MUSTERMANN', ' erika ')));
  check('how and when, signed: a wallet sign-in by default', hostSessionEntry(tok)?.via === 'wallet' && Math.abs(hostSessionEntry(tok).signedInAt - Date.now()) < 5000, JSON.stringify(hostSessionEntry(tok)));
  check('…or a module\'s, as it was minted', hostSessionEntry(mintHostSession('Mustermann', 'Erika', Date.now(), 'module:passkey'))?.via === 'module:passkey');
  check('the name is not in the token', !/mustermann|erika/i.test(Buffer.from(tok.split('.')[0], 'base64url').toString('utf8')));

  console.log('\nWhat does not admit');
  check('a changed payload', !hostSessionAdmits(`${Buffer.from('{"v":1,"exp":9999999999,"n":"x"}').toString('base64url')}.${tok.split('.')[1]}`));
  check('a changed signature', !hostSessionAdmits(`${tok.split('.')[0]}.${'A'.repeat(43)}`));
  check('three parts', !hostSessionAdmits(`${tok}.x`));
  check('not a string', !hostSessionAdmits(42) && !hostSessionAdmits(undefined) && !hostSessionAdmits(null));
  check('an expired token', !hostSessionAdmits(tok, Date.now() + (HOST_SESSION_TTL_S + 1) * 1000));
  check('still valid just before it runs out', hostSessionAdmits(tok, Date.now() + (HOST_SESSION_TTL_S - 60) * 1000));
  check('a person who is not on the list', !hostSessionAdmits(mintHostSession('Meier', 'Erika')));

  console.log('\nTaken off the list while the token lives');
  write([{ familyName: 'Schmidt', givenName: 'Hans-Peter' }]);
  check('the token stops admitting at once', !hostSessionAdmits(tok));
  check('the person still on the list is unaffected', hostSessionAdmits(mintHostSession('Schmidt', 'Hans-Peter')));
  write([{ familyName: 'Mustermann', givenName: 'Erika' }]);
  check('back on the list, the same token admits again', hostSessionAdmits(tok));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
