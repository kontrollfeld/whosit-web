// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * WHO is actually asking for someone's ID — and does the page say so?
 *
 * On a branded instance these can come apart. The page carries the operator's chosen name, logo and
 * colour (see ./branding), but the wallet shows whoever owns the ACCESS CERTIFICATE behind the
 * EUDIPLO tenant. That is not a configuration detail: EUDIPLO derives `client_id` as
 * `x509_hash:<SHA-256 of the DER>` from the certificate, so
 * `VERIFIER_CLIENT_ID` has no effect and the tenant alone decides the visible identity.
 *
 * Without a disclosure the page would show the brand name while the wallet shows the certificate
 * owner, and nothing in the interface would explain the gap.
 *
 * Whoever is shown one organisation and asked by another cannot give informed consent to the
 * request, and Art. 5a(4) EU 2024/1183 binds a request to a declared purpose and a declared
 * relying party. So the gap is not hidden, it is STATED — in the verification dialogue, above the
 * QR code, before anyone opens a wallet. A line in the startup log (`src/server.ts`) alone
 * would not do: that is the one place the person being asked never looks.
 *
 * This applies to every kind of operator, not only public ones. A bank, an insurer, a clinic, a
 * letting agent and a city desk differ in what they may ask for; they do not differ in owing the
 * person an answer to "who is asking".
 *
 * Two variables:
 *
 *   EUDI_RP_NAME     The legal entity that holds the access certificate behind
 *                    EUDIPLO_CLIENT_ID — a legal name, not a domain, not a tenant id.
 *   EUDI_BRAND_NAME  Already exists (./branding): whose name the page carries.
 *
 * NOT switchable off, deliberately: an operator who could suppress the sentence would be back at
 * the state this module exists to end. What an operator CAN do is make it unnecessary — run the
 * instance on their own tenant with their own certificate, set EUDI_RP_NAME to the same entity as
 * the brand, and the sentence disappears because there is nothing left to disclose.
 */
import { isDefaultVerifierTenant, verifierTenantId } from './eudiplo';

export interface RelyingPartyDisclosure {
  /** The legal entity behind the certificate, when the operator has named it. */
  name: string | null;
  /** Whose name the page carries, when that is someone else. */
  onBehalfOf: string | null;
  /** Must the client state this to the user before the wallet is opened? */
  disclose: boolean;
}

/**
 * Work out what has to be said.
 *
 * Disclosure is required when the page is branded AND any of:
 *
 *   - the instance queries through the DEFAULT tenant. Then the certificate is the default
 *     tenant owner's, whatever any name variable claims — this case ignores the names on purpose,
 *     because an operator who sets EUDI_RP_NAME to the branded organisation's own name while running on
 *     someone else's certificate has described the situation wrongly, and the description must
 *     not be able to switch the disclosure off.
 *   - EUDI_RP_NAME is unset. Unknown is not the same as identical; the honest reading of a
 *     missing value is "we cannot confirm these are the same party".
 *   - the two names differ.
 *
 * An UNBRANDED instance discloses nothing: the page carries no one else's name, so there is no
 * gap between what is shown and who asks. That keeps this module a complete no-op on whosit.eu
 * and on every self-hosted instance that has not set EUDI_BRAND_NAME — the same condition
 * ./branding holds itself to.
 */
export function relyingParty(
  brandName: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RelyingPartyDisclosure {
  const name = (env.EUDI_RP_NAME || '').trim() || null;
  const brand = (brandName || '').trim() || null;
  if (!brand) return { name, onBehalfOf: null, disclose: false };
  const disclose = isDefaultVerifierTenant() || !name || name !== brand;
  return { name, onBehalfOf: disclose ? brand : null, disclose };
}

/** What a page that belongs to a test instance has to say, besides that it is one. */
export interface TestInstance {
  /** The brand no registration of its own is set up for here, or null when that does not apply. */
  registrationMissing: string | null;
  /** Test IDs are accepted (EUDI_TEST_IDS): the page says that a name proves nothing here. */
  testIds: boolean;
}

/**
 * Is this instance a test, and what follows from it? Null when it is not.
 *
 *   EUDI_TEST_INSTANCE=true          the operator says: this is for trying things out.
 *   EUDI_TEST_INSTANCE=unregistered  the same, and the brand has no registration of its own yet:
 *                                    the ID request runs under somebody else's.
 *   EUDI_TEST_IDS=true               test IDs are accepted, whatever else the instance is for: a
 *                                    live service on a sandbox trust list, for one.
 *
 * Why the page says it all the time: a test instance looks exactly like a live one, down to the
 * name in its header. Whoever is invited to one should know before they reach for their wallet,
 * and nobody should take it for the finished service.
 *
 * Whether the brand is registered is stated by the operator, not worked out here. Two different
 * names do not prove it (a registered company may run a service under another name), and neither
 * does the tenant. Where the page has nothing to disclose, nothing is claimed either.
 */
export function testInstance(
  d: RelyingPartyDisclosure,
  env: NodeJS.ProcessEnv = process.env,
): TestInstance | null {
  const testIds = /^(1|true|yes)$/.test((env.EUDI_TEST_IDS || '').trim().toLowerCase());
  const value = (env.EUDI_TEST_INSTANCE || '').trim().toLowerCase();
  if (!/^(1|true|yes|unregistered)$/.test(value)) {
    return testIds ? { registrationMissing: null, testIds } : null;
  }
  return { testIds, registrationMissing: value === 'unregistered' ? d.onBehalfOf : null };
}

/**
 * The startup line. A warning, not an abort: the instance is not unsafe, it is under-described,
 * and the client already says so in the blunter of its two wordings. Aborting would take a
 * running instance down on the next deployment for something the person is being told anyway.
 */
export function relyingPartyWarning(d: RelyingPartyDisclosure): string | null {
  if (!d.disclose) return null;
  if (!d.name) {
    return (
      `⚠️  This instance is branded "${d.onBehalfOf}" but does not say who actually holds the ` +
      `access certificate (EUDI_RP_NAME is unset). The verification dialogue therefore tells ` +
      `only that the request does NOT come from "${d.onBehalfOf}" — set EUDI_RP_NAME to ` +
      `the legal entity behind tenant "${verifierTenantId()}" so it can name them instead.`
    );
  }
  return (
    `ℹ️  Branded "${d.onBehalfOf}", querying wallets as "${d.name}" (tenant ` +
    `"${verifierTenantId()}"). The verification dialogue states this before the wallet opens. ` +
    `It disappears once the instance runs on ${d.onBehalfOf}'s own tenant and certificate.`
  );
}
