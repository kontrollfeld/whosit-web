// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * WRP policy — the regulatory boundary of this Relying Party, in one file.
 *
 * To be an approvable Wallet Relying Party under eIDAS 2.0 (EU 2024/1183) / the ARF, this
 * service must NOT act as an open proxy for arbitrary identity queries. So the set of
 * attributes a client may ever cause this service to ask a wallet for is fixed HERE, before the
 * first request, and cannot be widened by any request, room config or embed parameter.
 *
 * Why its own module (and not, say, inside eudiplo.ts): this is the one artifact an
 * auditor should be able to read end-to-end without following imports. Both the transport
 * layer (`eudiplo.ts`, which enforces it against the outgoing DCQL query) and the request
 * vocabulary (`credential-profiles.ts`, whose `SemanticAttr` is DERIVED from it) point at
 * this single source of truth. `eudiplo.ts` re-exports it for convenience.
 *
 * Two properties matter and are tested by construction:
 *   1. `ALLOWED_PID_ATTRIBUTES` is the ONLY place the permitted set is decided.
 *   2. Nothing outside it can reach a wallet — see the egress gate in `eudiplo.ts`.
 *
 * WHAT IS CONFIGURABLE, AND WHAT IS NOT. No operator can WIDEN what a wallet is asked on their
 * own word. That property is load-bearing. What an operator may do is SELECT (`EUDI_WRP_POLICY`):
 *
 *   - one of the named policies written down below — each one reviewed, committed, and readable
 *     in this same file; or
 *   - `own-registration`: purpose and attributes come out of this party's own registration
 *     certificate. Then the REGISTRAR's word stands where the reviewed source stands otherwise.
 *     The certificate is believed only after its signature was checked against the registrar CAs
 *     pinned in ./registrar-cas; there is no variable to name another one. See
 *     ./registered-purpose, which is the other file to read.
 *
 * Why selection and not free configuration: a second deployment can serve a different legal
 * entity (an authority under its own WRP registration) whose lawful attribute set differs
 * from the default one. Letting the environment invent an attribute would hand the boundary to whoever
 * controls the deployment and break the "read one file end-to-end" promise above. Letting it
 * pick from a fixed menu keeps both: the menu is here, in code, and every entry is bounded by
 * `KNOWN_PID_ATTRIBUTES` — which in turn cannot grow without a mapping in
 * `pid-claims.ts`, because `MDOC_KEYS`/`SDJWT_PATHS` are `Record<SemanticAttr, …>`
 * and the compiler refuses an unmapped attribute. The vocabulary bounds `own-registration` too.
 *
 * The other knob is `EUDI_WRP_STRICT`: whether an out-of-scope REQUEST is refused outright or
 * quietly narrowed to the whitelist. Both modes send the wallet exactly the same thing —
 * the knob changes error reporting, never data minimisation. See `wrpStrict()`.
 */
import { loadRegistrationCert } from './registration-cert';
import { readRegisteredPurpose, sameSet, type PidFormat, type RegisteredPurpose } from './registered-purpose';

/**
 * Attributes an approved WRP may request for the purpose declared in `WRP_PURPOSE_ID`.
 * Data minimisation (Art. 5a(4) EU 2024/1183): the least identifying set that still
 * supports "I know who I am talking to".
 *
 *   given_name    — first name (PID)
 *   family_name   — last name (PID)
 *   age_over_18   — ZKP-style age assertion; the BOOLEAN only, never a birth date
 *   pseudonym_id  — ephemeral pairwise identifier, DERIVED server-side (see pseudonym.ts);
 *                   deliberately NOT requested from the wallet, see WALLET_REQUESTABLE
 */
/**
 * The complete vocabulary this codebase can put into a wallet request — the OUTER bound.
 * No policy below may exceed it, and it cannot grow without a claim mapping in
 * `pid-claims.ts` (`MDOC_KEYS`/`SDJWT_PATHS` are `Record<SemanticAttr, …>`, so the
 * compiler rejects an unmapped addition). Being listed here does NOT make an attribute
 * requestable — only a policy that names it does.
 */
export const KNOWN_PID_ATTRIBUTES = [
  'given_name',
  'family_name',
  'age_over_18',
  'pseudonym_id',
  'birth_date',
  'issuing_country',
  'address',
  'nationality',
  // Every attribute of the German PID as ONE request — only for the policy 'pid-full-sandbox',
  // which exists to see what a wallet actually delivers. Not a shortcut for any real purpose.
  'pid_all',
] as const;

export type AllowedPidAttribute = (typeof KNOWN_PID_ATTRIBUTES)[number];

export interface WrpPolicy {
  /** Stable id, published under /wrp-policy and used in audit lines. */
  purposeId: string;
  purposeText: string;
  complianceNote: string;
  /** What this registration permits. A SUBSET of KNOWN_PID_ATTRIBUTES, by construction. */
  attributes: readonly AllowedPidAttribute[];
  /**
   * What stands behind the entry — published, so nobody has to take a name for a registration:
   *
   *   'registered'    a WRP registration covers exactly this purpose and these attributes.
   *   'sandbox-only'  no registration covers it yet. Usable against a sandbox verifier, to show a
   *                   prospective relying party its own flow; the server says so at startup and in
   *                   the descriptor. Before production it needs that party's own registration —
   *                   and then becomes 'registered', or goes.
   *   'template'      to copy, not to run (see 'kommune-buergerservice').
   *
   * A label, not a gate: what a wallet may be asked stays bounded by `attributes` alone. What
   * the label prevents is the quiet drift of a sandbox entry into production use.
   */
  status: 'registered' | 'sandbox-only' | 'template';
}

/**
 * The menu. One entry per approved WRP registration.
 *
 * Adding an entry is a code change, a review and a deploy — deliberately. The attribute set
 * of an entry must follow that entity's actual registration, not the other way round: the
 * registration decides what may lawfully be asked, this file only records it.
 */
export const WRP_POLICIES: Record<string, WrpPolicy> = {
  /** whosit.eu itself. These are exactly the values that shipped before policies existed —
   *  an instance without EUDI_WRP_POLICY must behave identically. */
  'p2p-call': {
    purposeId: 'identity-verification-p2p-call',
    purposeText: 'Identitätsverifikation für sichere P2P-Kommunikation',
    complianceNote: 'Gemäß eIDAS 2.0 WRP-Zulassung auf datensparsame Basis-Attribute beschränkt.',
    attributes: ['given_name', 'family_name', 'age_over_18', 'pseudonym_id'],
    status: 'registered',
  },

  /**
   * Letting a flat: identify a prospective tenant before a contract — name, date of birth and
   * the registered address, as a landlord's self-disclosure asks for them.
   *
   * SANDBOX ONLY. No registration covers this purpose today; the entry exists so a letting
   * company can see and test its own flow against the sandbox verifier. For production that
   * company needs its OWN WRP registration for exactly this purpose and these attributes, and its
   * instance its OWN EUDIPLO tenant — at which point this entry is re-labelled 'registered' with
   * the wording of that registration, or replaced by one that carries it.
   *
   * The date of birth is what makes a name unique; the address is the contract address. Both are
   * materially more than a call needs, which is why they live in a policy of their own and never
   * in 'p2p-call'.
   */
  'immobilien-mieterpruefung': {
    purposeId: 'tenant-identity-verification',
    purposeText: 'Identitätsprüfung von Mietinteressenten vor Abschluss eines Mietvertrags (Sandbox)',
    complianceNote:
      'Nur im Sandbox-Betrieb: Für diesen Zweck besteht noch keine WRP-Registrierung. Vor dem Produktivbetrieb braucht der Vermieter eine eigene Registrierung für genau diese Angaben.',
    attributes: ['given_name', 'family_name', 'birth_date', 'address', 'pseudonym_id'],
    status: 'sandbox-only',
  },

  /**
   * Registering guests of a hotel, an apartment or a holiday flat (§§ 29, 30 Bundesmeldegesetz):
   * the registration form asks for name, date of birth, address and nationality — of the person
   * checking in and of everyone staying with them.
   *
   * SANDBOX ONLY, like 'immobilien-mieterpruefung' and for the same reason: no registration covers
   * this purpose today. It lets an accommodation provider try its check-in against the
   * sandbox verifier; production needs the provider's own registration for exactly these
   * attributes and its own EUDIPLO tenant.
   *
   * Nationality is the attribute that sets it apart: since 2025 the registration form is required
   * for guests of foreign nationality only, so it is what the form exists to establish.
   */
  'beherbergung-meldeschein': {
    purposeId: 'accommodation-guest-registration',
    purposeText: 'Anmeldung von Gästen in Beherbergungsstätten nach §§ 29, 30 Bundesmeldegesetz (Sandbox)',
    complianceNote:
      'Nur im Sandbox-Betrieb: Für diesen Zweck besteht noch keine WRP-Registrierung. Vor dem Produktivbetrieb braucht der Beherbergungsbetrieb eine eigene Registrierung für genau diese Angaben.',
    attributes: ['given_name', 'family_name', 'birth_date', 'address', 'nationality', 'pseudonym_id'],
    status: 'sandbox-only',
  },

  /**
   * A request to a public authority — a report, a question about one's own account, an
   * application by online form: name, date of birth and the registered address, so the
   * authority knows beyond doubt who writes before it answers about that person's affairs.
   *
   * SANDBOX ONLY, like 'immobilien-mieterpruefung': no registration covers this purpose today. It
   * lets an authority try its forms and its request management against the sandbox verifier,
   * under a purpose that says what happens — a tenant check would be the wrong text to show a
   * citizen. For production the authority needs its OWN registration and EUDIPLO tenant, and
   * then a policy built from 'kommune-buergerservice' with the wording of that registration.
   *
   * The attribute set is the tenant check's, on purpose and in the same order: a sandbox
   * registration certificate that lists name, date of birth and address covers both queries.
   */
  'behoerde-anliegen': {
    purposeId: 'authority-request-identity-verification',
    purposeText: 'Identitätsprüfung bei Anliegen an eine Behörde, etwa über ein Online-Formular (Sandbox)',
    complianceNote:
      'Nur im Sandbox-Betrieb: Für diesen Zweck besteht noch keine WRP-Registrierung. Vor dem Produktivbetrieb braucht die Behörde eine eigene Registrierung für genau diese Angaben.',
    attributes: ['given_name', 'family_name', 'birth_date', 'address', 'pseudonym_id'],
    status: 'sandbox-only',
  },

  /**
   * Testing what a wallet delivers: every attribute of the German PID (rulebook 1.0.1), in both
   * formats, as one request — names, dates, place of birth, address, nationality, birth name,
   * academic title, document type, every age group, the issuer and the eID's raw date of birth.
   *
   * SANDBOX ONLY, and it stays so: no real purpose needs all of this, so no registration for
   * production will ever cover it. It exists for the people who build and run a verifier, to see
   * which claims a wallet sends, in which format, and which of them arrive empty.
   *
   * One attribute, `pid_all`, rather than the parts: a registration certificate authorizes an
   * exact claims array, so a host picking a subset would build a request no certificate lists.
   * The order of the claims is fixed in `pid-claims.ts` (FULL_PID) and is the order the
   * certificate has to list them in.
   */
  'pid-full-sandbox': {
    purposeId: 'pid-attribute-test',
    purposeText: 'Test, welche Angaben eine Wallet aus der PID liefert (Sandbox)',
    complianceNote:
      'Nur im Sandbox-Betrieb: Fragt jede Angabe der PID ab, um zu prüfen, was eine Wallet liefert. Für einen echten Zweck ist das zu viel; im Livebetrieb deckt es keine Registrierung.',
    attributes: ['pid_all'],
    status: 'sandbox-only',
  },

  /**
   * TEMPLATE for a public-authority instance — to copy, not to use.
   *
   * NOT IN SERVICE and not fit for use. An authority MUST replace three things before this
   * becomes a real policy:
   *
   * 1. **The attribute list.** It is a placeholder here. What may lawfully be requested is
   *    decided by the authority's WRP registration — this file merely records it, it does not
   *    create any entitlement.
   * 2. **`purposeText` and `complianceNote`.** Both are shown to the citizen and appear in the
   *    audit record, and must name the actual body and the actual purpose. Placeholder text
   *    would not be purpose binding, it would be an assertion.
   * 3. **The verifier identity.** The instance must run under the authority's OWN EUDIPLO
   *    tenant with their certificate, otherwise it requests under someone else's
   *    registration. The server warns at startup when a non-default policy runs on the
   *    default tenant.
   *
   * Deliberately in source and NOT extendable by environment variable: which attributes a
   * policy permits should be readable and versioned, not settable at runtime.
   */
  'kommune-buergerservice': {
    purposeId: 'buergerservice-identitaetspruefung',
    purposeText: 'Identitätsprüfung im Bürgerservice der Kommune (VORLAGE — ersetzen)',
    complianceNote:
      'VORLAGE — durch die tatsächliche WRP-Zulassung der Behörde ersetzen. Abfrage beschränkt auf die für den Vorgang erforderlichen Angaben.',
    attributes: ['given_name', 'family_name', 'birth_date', 'address', 'pseudonym_id'],
    status: 'template',
  },
};

// Backwards compatibility: an older name of the template.
// It stays valid so that an already-configured EUDI_WRP_POLICY does not trigger a
// startup abort (assertPolicyOrExit lets no unknown name through — correct in general, but
// here it would be a self-inflicted outage). Points at the same policy.
WRP_POLICIES['lhd-buergerservice'] = WRP_POLICIES['kommune-buergerservice'];

/** Selected per deployment. An unknown name must stop the server — see assertPolicyOrExit. */
const POLICY_NAME = (process.env.EUDI_WRP_POLICY || 'p2p-call').trim();

/**
 * The policy that is not written down here: purpose and attributes come from this party's own
 * registration certificate (EUDI_REGISTRATION_CERT / _FILE).
 *
 * Why it exists: a registration is granted per party and purpose. With a menu in source, every
 * party that registers a purpose of its own would need a release of this code — in which somebody
 * types off what the registrar has already signed.
 *
 * Read ONCE, at start: a changed certificate takes effect with a restart, like any policy.
 */
export const OWN_REGISTRATION = 'own-registration';
export function ownRegistration(): boolean {
  return POLICY_NAME === OWN_REGISTRATION;
}

/** Of the vocabulary, what a wallet can be asked for at all (the rest is derived, see below). */
const WALLET_VOCABULARY = KNOWN_PID_ATTRIBUTES.filter((a) => a !== 'pseudonym_id');

let registrationProblem: string | null = null;
function readOwnRegistration(): RegisteredPurpose | null {
  try {
    const cert = loadRegistrationCert();
    if (!cert) throw new Error('no certificate configured — set EUDI_REGISTRATION_CERT_FILE or EUDI_REGISTRATION_CERT');
    return readRegisteredPurpose(cert.jwt, WALLET_VOCABULARY);
  } catch (e: any) {
    registrationProblem = e?.message || String(e);
    return null;
  }
}
const REGISTERED = ownRegistration() ? readOwnRegistration() : null;

/**
 * An `own-registration` policy as a WrpPolicy. Without an accepted certificate it permits NOTHING —
 * never the default policy's attributes — and the server does not start (assertPolicyOrExit).
 *
 * No `pseudonym_id`: a certificate cannot list what no wallet delivers, so it cannot authorize it.
 */
function registeredPolicy(r: RegisteredPurpose | null): WrpPolicy {
  return {
    purposeId: OWN_REGISTRATION,
    purposeText: r?.text ?? '',
    complianceNote: r?.environment === 'sandbox'
      ? 'Nur im Sandbox-Betrieb: Zweck und Angaben stammen aus einer Test-Registrierung.'
      : 'Zweck und Angaben stammen aus der amtlichen Registrierung dieses Anbieters.',
    attributes: KNOWN_PID_ATTRIBUTES.filter((a) => r?.selections.some((s) => s.attributes.includes(a))),
    status: r?.environment === 'live' ? 'registered' : 'sandbox-only',
  };
}

const ACTIVE: WrpPolicy = ownRegistration()
  ? registeredPolicy(REGISTERED)
  : WRP_POLICIES[POLICY_NAME] ?? WRP_POLICIES['p2p-call'];

export function activePolicyName(): string {
  return ownRegistration() || WRP_POLICIES[POLICY_NAME] ? POLICY_NAME : 'p2p-call';
}

/**
 * `EUDI_WRP_NARROW` — per-instance NARROWING within the selected policy.
 *
 * The rule at the top of this file stays load-bearing: no operator WIDENS what a wallet is
 * asked. This variable cannot. It is intersected with the active policy, never unioned, so the
 * result is always a SUBSET of a set that was reviewed above or signed by the registrar.
 *
 * Why it exists: an instance runs under one registration but serves a single purpose, and that
 * purpose is often narrower than the registration. The registration is drawn wide enough to
 * cover every deployment; a single deployment covers one. A support line that only needs
 * "who am I talking to" should not ask for a date of birth merely because the registration
 * would permit it. Data minimisation (Art. 5a(4) EU 2024/1183) is an
 * obligation per PROCESSING, not per registration — so an instance must be able to ask for LESS
 * without a code change, while asking for MORE stays a code change forever.
 *
 * What it is NOT: a way to configure a new policy. An attribute that is not in the selected
 * policy is refused at startup, not silently ignored — see `assertNarrowOrExit`.
 *
 * Unset or empty → no-op: `ALLOWED_PID_ATTRIBUTES` is exactly the policy's set, and an
 * instance that does not use this variable is entirely unaffected.
 *
 *     EUDI_WRP_NARROW=given_name,family_name
 */
const NARROW: readonly string[] = (process.env.EUDI_WRP_NARROW || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/** Is this instance asking for less than its registration permits? */
export function wrpNarrowed(): boolean {
  return NARROW.length > 0;
}

/**
 * Refuse to start on a policy name that does not exist.
 *
 * Falling back silently would be the worst outcome: a deployment meant to run under an
 * authority's narrow registration would quietly serve the default one instead, and nothing in the UI
 * would say so. Called from the server's startup path.
 */
export function assertPolicyOrExit(log: (m: string) => void = console.error): void {
  if (ownRegistration()) {
    if (!REGISTERED) {
      log(
        `FATAL: EUDI_WRP_POLICY="${OWN_REGISTRATION}" takes purpose and attributes from the ` +
          `registration certificate, and it cannot be used: ${registrationProblem}. ` +
          `Without it this instance may ask a wallet for nothing — hence the abort.`,
      );
      process.exit(1);
    }
    for (const line of REGISTERED.ignored) log(`⚠️  Registration certificate, not used: ${line}`);
    if (REGISTERED.environment === 'sandbox') {
      log(
        '⚠️  The registration certificate is one of the registrar\'s SANDBOX. Run this instance ' +
          'against a sandbox verifier only; production needs the live registration.',
      );
    }
    return;
  }
  const p = WRP_POLICIES[POLICY_NAME];
  if (p?.status === 'sandbox-only') {
    // Not fatal: running it against a sandbox verifier is what the entry is for. Said at every
    // start, so it cannot slide into production unnoticed.
    log(
      `⚠️  EUDI_WRP_POLICY="${POLICY_NAME}" is SANDBOX ONLY: no WRP registration covers this purpose ` +
        `and these attributes [${p.attributes.join(', ')}]. Run it against a sandbox verifier only; ` +
        `production needs the relying party's own registration and its own EUDIPLO tenant.`,
    );
  }
  if (p) return;
  log(
    `FATAL: EUDI_WRP_POLICY="${POLICY_NAME}" is not a known WRP policy. ` +
      `Known: [${[...Object.keys(WRP_POLICIES), OWN_REGISTRATION].join(', ')}]. ` +
      `Silently falling back to the default policy would run this instance under the wrong ` +
      `registration — hence the abort.`,
  );
  process.exit(1);
}

/**
 * What this instance may ask for: the ACTIVE policy, optionally narrowed by
 * `EUDI_WRP_NARROW`. Everything downstream reads this and needs no change — the retired
 * set, the wallet-requestable set, the egress gate and the published descriptor all derive
 * from here, so a narrowed instance is narrow everywhere at once.
 *
 * `filter` over `KNOWN_PID_ATTRIBUTES` rather than over the policy: it fixes the canonical
 * ORDER in one place, so neither the policy's spelling nor the operator's spelling of
 * EUDI_WRP_NARROW can change the EUDIPLO config id derived from this list.
 */
export const ALLOWED_PID_ATTRIBUTES: readonly AllowedPidAttribute[] =
  KNOWN_PID_ATTRIBUTES.filter(
    (a) => ACTIVE.attributes.includes(a) && (NARROW.length === 0 || NARROW.includes(a)),
  );

/**
 * Under `own-registration`: the sets of attributes that may be asked TOGETHER, in the
 * certificate's order. `null` under every other policy, where any combination may be asked.
 *
 * A certificate authorizes exact claim sets. "Name and date of birth" does not authorize the name
 * alone, and the wallet refuses a request no entry lists. So the gates below accept a registered
 * set as a whole, and reduce anything else to a registered part of it — or to nothing. They never
 * complete it to a registered set: that would ask a person for more than the host chose.
 */
export const REGISTERED_SELECTIONS: readonly (readonly AllowedPidAttribute[])[] | null = ownRegistration()
  ? (REGISTERED?.selections ?? [])
    .filter((s) => s.attributes.every((a) => ALLOWED_PID_ATTRIBUTES.includes(a)))
    .map((s) => ALLOWED_PID_ATTRIBUTES.filter((a) => s.attributes.includes(a)))
  : null;

function isRegisteredSelection(attrs: readonly AllowedPidAttribute[]): boolean {
  return !REGISTERED_SELECTIONS || REGISTERED_SELECTIONS.some((s) => sameSet(s, attrs));
}

/**
 * The claims the certificate lists for this selection in this format. `null`: it lists none, so
 * the request must not be made. `undefined`: another policy, which does not fix them.
 */
export function registeredClaims(
  attrs: readonly AllowedPidAttribute[], format: string,
): (string | number)[][] | null | undefined {
  if (!ownRegistration()) return undefined;
  return REGISTERED?.selections.find((s) => sameSet(s.attributes, attrs))?.claims[format as PidFormat] ?? null;
}

/**
 * Refuse to start on a narrowing that does not fit the selected policy.
 *
 * Three separate refusals, all of them silent failures if they were tolerated:
 *
 *   1. A name outside the policy. Ignoring it would mean the operator believes they
 *      configured an attribute and the instance never asks for it — the mistake would only
 *      surface as "the wallet did not show the field", with nothing pointing at this
 *      variable. Note the asymmetry that makes this safe: an unrecognised name can only
 *      ever be REFUSED here, never granted. There is no path from this variable to a wider
 *      request.
 *   2. An empty intersection. An instance that may ask for nothing can verify nobody; every
 *      call would end in the anonymous direction while the interface still offers
 *      identification.
 *   3. Nothing but derived attributes. `pseudonym_id` alone builds a DCQL query with zero
 *      claims — a wallet prompt that proves nothing (same rule the request path applies in
 *      `assertAllowedAttributes`).
 *
 * Called from the server's startup path, right after `assertPolicyOrExit`.
 */
export function assertNarrowOrExit(log: (m: string) => void = console.error): void {
  if (!NARROW.length) return;
  const policyAttrs = ACTIVE.attributes as readonly string[];
  const unknown = NARROW.filter((a) => !policyAttrs.includes(a));
  if (unknown.length) {
    log(
      `FATAL: EUDI_WRP_NARROW names [${unknown.join(', ')}], which policy ` +
        `'${activePolicyName()}' does not permit. This variable can only narrow, never widen: ` +
        `pick from [${policyAttrs.join(', ')}], or change the policy in src/wrp-policy.ts — ` +
        `which is a code change, a review and a deploy, deliberately.`,
    );
    process.exit(1);
  }
  if (!ALLOWED_PID_ATTRIBUTES.length) {
    log(
      `FATAL: EUDI_WRP_NARROW leaves no attribute at all. An instance that may ask for ` +
        `nothing can verify nobody — unset the variable instead of emptying it.`,
    );
    process.exit(1);
  }
  if (!requiresWalletPresentation(ALLOWED_PID_ATTRIBUTES)) {
    log(
      `FATAL: EUDI_WRP_NARROW leaves only derived attributes ` +
        `[${ALLOWED_PID_ATTRIBUTES.join(', ')}]. Those are computed by this server, not ` +
        `presented by a wallet, so the request would carry no claim and prove nothing. ` +
        `Add at least one of [${ACTIVE.attributes.filter((a) => a !== 'pseudonym_id').join(', ')}].`,
    );
    process.exit(1);
  }
  if (REGISTERED_SELECTIONS && !REGISTERED_SELECTIONS.length) {
    log(
      `FATAL: EUDI_WRP_NARROW leaves [${ALLOWED_PID_ATTRIBUTES.join(', ')}], and the registration ` +
        `certificate lists no set of attributes made of these alone. It lists: ` +
        `${(REGISTERED?.selections ?? []).map((s) => `[${s.attributes.join(', ')}]`).join(' ')}.`,
    );
    process.exit(1);
  }
}

/**
 * Attributes this codebase COULD ask for but this deployment's policy does not permit.
 *
 * DERIVED, not written down: known vocabulary minus the active policy. That matters because
 * policies are selectable — a hard-coded list would keep publishing `address` as "given
 * up" on an instance whose registration actually permits it, i.e. the endpoint would lie at
 * exactly the point where it is meant to be checkable.
 *
 * Enforces nothing — the refusal comes from these simply not being in
 * `ALLOWED_PID_ATTRIBUTES`. It earns its place twice over:
 *   - `PolicyViolationError` names them separately, so a caller learns their request was
 *     once valid and is now deliberately gone, instead of reading "not permitted" and
 *     hunting for a typo;
 *   - `policyDescriptor()` publishes them, which turns the allow-list into a FALSIFIABLE
 *     claim: not just "these four are asked for" but "these three were given up". For an
 *     auditor that documents a data-minimisation decision rather than a mere absence.
 *
 * These are exactly what an ALREADY-SHIPPED client (an older app build, a cached embed)
 * can still put on the wire, which is what the transitional mode below exists for.
 */
export const RETIRED_ATTRIBUTES: readonly AllowedPidAttribute[] = KNOWN_PID_ATTRIBUTES.filter(
  (a) => !ALLOWED_PID_ATTRIBUTES.includes(a),
);

/** Attributes computed by this server rather than presented by a wallet.
 *  MUST be declared before WALLET_REQUESTABLE — that derives from this, and `const` is not
 *  hoisted: the other way round, the module crashes on load. */
export const DERIVED_ATTRIBUTES: readonly AllowedPidAttribute[] = ['pseudonym_id'];

/**
 * Of the allowed attributes, those actually asked of the wallet over OpenID4VP.
 *
 * DERIVED rather than enumerated, because policies are selectable: a fixed list would
 * keep requesting a fixed subset under a policy with additional attributes —
 * the permission would sit in the policy, the request would stay narrow, and nobody would see
 * the contradiction.
 *
 * `pseudonym_id` drops out here: the ARF PID rulebook (`eu.europa.ec.eudi.pid.1`) knows no
 * such claim, and asking for it would produce a DCQL no wallet can satisfy. It is derived
 * instead — see `pseudonym.ts`.
 */
export const WALLET_REQUESTABLE: readonly AllowedPidAttribute[] = ALLOWED_PID_ATTRIBUTES.filter(
  (a) => !(DERIVED_ATTRIBUTES as readonly string[]).includes(a),
);

/**
 * What a host presents to be checked against a host list: the request under THIS policy that
 * yields both names, or nothing when the policy yields none.
 *
 * Usually `given_name` and `family_name`. Under a policy that requests the whole PID as
 * `pid_all` it is `pid_all`: the names arrive inside it, and a registration certificate
 * authorizes an exact claims array, so asking for the two names alone would build a request no
 * certificate lists and the wallet would refuse it.
 *
 * Under `own-registration` it is the smallest registered selection that contains both names.
 *
 * Empty: the policy asks for no name, and a host list has nothing to compare (assertHostGateOrExit).
 */
export const HOST_NAME_ATTRIBUTES: readonly AllowedPidAttribute[] =
  REGISTERED_SELECTIONS
    ? smallest(REGISTERED_SELECTIONS.filter((s) => s.includes('given_name') && s.includes('family_name')))
      ?? REGISTERED_SELECTIONS.find((s) => s.includes('pid_all'))
      ?? []
    : WALLET_REQUESTABLE.includes('given_name') && WALLET_REQUESTABLE.includes('family_name')
      ? ['given_name', 'family_name']
      : WALLET_REQUESTABLE.includes('pid_all')
        ? ['pid_all']
        : [];

function smallest(list: readonly (readonly AllowedPidAttribute[])[]): readonly AllowedPidAttribute[] | undefined {
  return [...list].sort((a, b) => a.length - b.length)[0];
}

/**
 * What a new room starts with, per direction: the family name both ways. Under `own-registration`
 * what comes closest — asked of the guest, the smallest registered selection with the family name
 * (else the smallest at all); shown by the host, only one that consists of name and age. A host
 * must not find their own address preselected because the registration is about the guests'.
 */
const CONTACT_ATTRIBUTES: readonly AllowedPidAttribute[] = ['given_name', 'family_name', 'age_over_18'];
export const DEFAULT_REQUESTED: readonly AllowedPidAttribute[] = REGISTERED_SELECTIONS
  ? smallest(REGISTERED_SELECTIONS.filter((s) => s.includes('family_name'))) ?? smallest(REGISTERED_SELECTIONS) ?? []
  : ['family_name'];
export const DEFAULT_DISCLOSED: readonly AllowedPidAttribute[] = REGISTERED_SELECTIONS
  ? smallest(REGISTERED_SELECTIONS.filter((s) => s.includes('family_name') && s.every((a) => CONTACT_ATTRIBUTES.includes(a)))) ?? []
  : ['family_name'];

/** The widest set this instance may ask for in ONE request. */
export const WIDEST_REQUEST: readonly AllowedPidAttribute[] = REGISTERED_SELECTIONS
  ? [...REGISTERED_SELECTIONS].sort((a, b) => b.length - a.length)[0] ?? []
  : ALLOWED_PID_ATTRIBUTES;

/**
 * Purpose binding. ONE purpose per instance: every presentation request this service can
 * emit serves it, which is what makes the whitelist above defensible. The id is the
 * stable key used in the audit log; the text is what the user is shown and what is put
 * into the DCQL `purpose` field for the wallet to display.
 */
export const WRP_PURPOSE_ID = ACTIVE.purposeId;
export const WRP_PURPOSE_TEXT = ACTIVE.purposeText;
/** Shown under the attribute picker; also the wording used on the public pages. */
export const WRP_COMPLIANCE_NOTE = ACTIVE.complianceNote;

/**
 * Enforcement mode for out-of-scope REQUESTS.
 *
 *   off (default, "transitional") — narrow the request to the whitelist, audit the
 *     violation, carry on. Exists because clients are already deployed: older app
 *     builds still offer birth_date / issuing_country / address, and they do
 *     not understand a `policy_violation` error, so refusing would surface as an opaque
 *     failure with the room config silently not applying. Narrowing keeps those users
 *     working — on less data than they asked for, which is the safe direction.
 *   on ("strict") — refuse with `policy_violation` (HTTP 400 / WS error), the clearest
 *     position for an approval audit. Enable it once deployed clients handle `policy_violation`.
 *
 * What does NOT change between the modes: the DCQL query sent to the wallet, the claims
 * accepted back, and the audit record. A narrowed request and a refused one both result in
 * zero out-of-scope attributes reaching a wallet — the egress gate in `eudiplo.ts` is hard
 * in both modes. This knob is about how loudly a request fails, not about what is asked for.
 *
 * Read per call rather than cached at import: keeps it testable and lets an operator flip
 * it with a restart-free config reload if one is ever added.
 */
export function wrpStrict(): boolean {
  return (process.env.EUDI_WRP_STRICT ?? 'off') === 'on';
}

export function isAllowedPidAttribute(x: unknown): x is AllowedPidAttribute {
  return typeof x === 'string' && (ALLOWED_PID_ATTRIBUTES as readonly string[]).includes(x);
}
export function isWalletRequestable(a: AllowedPidAttribute): boolean {
  return WALLET_REQUESTABLE.includes(a);
}
export function isDerived(a: AllowedPidAttribute): boolean {
  return DERIVED_ATTRIBUTES.includes(a);
}

/**
 * Does this attribute set require a wallet ceremony at all?
 *
 * False for the empty set (the anonymous direction) AND for a set of nothing but derived
 * attributes — `pseudonym_id` alone would build a DCQL query with zero claims, i.e. a
 * wallet prompt that proves nothing. Callers use this instead of `attrs.length === 0` to
 * decide "this participant has nothing to present".
 */
export function requiresWalletPresentation(attrs: readonly AllowedPidAttribute[]): boolean {
  return attrs.some((a) => isWalletRequestable(a));
}

/**
 * A client asked for something outside the whitelist. Carries `status = 400` so HTTP
 * callers can pass it straight through, and `code` so the WebSocket path can send a
 * machine-readable rejection. `rejected` never contains attribute VALUES — only names.
 */
export class PolicyViolationError extends Error {
  readonly status = 400;
  readonly code = 'policy_violation';
  readonly rejected: string[];
  /** Of `rejected`, those that this service USED to support (see RETIRED_ATTRIBUTES). */
  readonly retired: string[];
  constructor(rejected: string[]) {
    // Name the retired attributes separately. "removed with the eIDAS 2.0 scoping" tells a
    // caller their request was once valid and is now deliberately gone — actionable.
    // "not permitted" alone would read like a typo and send someone hunting for the right
    // spelling. This is the whole reason RETIRED_ATTRIBUTES exists as a constant.
    const retired = rejected.filter((r) => (RETIRED_ATTRIBUTES as readonly string[]).includes(r));
    const others = rejected.filter((r) => !retired.includes(r));
    const parts: string[] = [];
    if (retired.length) {
      parts.push(
        `[${retired.join(', ')}] were removed with the eIDAS 2.0 purpose scoping ` +
          `(EU 2024/1183) and are no longer requestable`,
      );
    }
    if (others.length) {
      parts.push(`[${others.join(', ')}] are not permitted for purpose '${WRP_PURPOSE_ID}'`);
    }
    super(`Policy violation: ${parts.join('; ')}. Allowed: [${ALLOWED_PID_ATTRIBUTES.join(', ')}].`);
    this.name = 'PolicyViolationError';
    this.rejected = rejected;
    this.retired = retired;
  }
}

/** Marker appended to a rejected name when the set is structurally incoherent rather
 *  than out of scope — so an audit line says WHY, not just WHAT. */
const NEEDS_WALLET_ATTR = '#requires-a-wallet-attribute';
/** The same for a set the registration certificate does not list (REGISTERED_SELECTIONS). */
const NOT_REGISTERED_TOGETHER = '#not-registered-as-this-set';

/**
 * Normalise an allowed set: de-duplicate and return it in canonical (whitelist) order, so
 * the order a client sends cannot change the resulting EUDIPLO config id.
 */
function canonical(attrs: readonly AllowedPidAttribute[]): AllowedPidAttribute[] {
  const set = new Set(attrs);
  return ALLOWED_PID_ATTRIBUTES.filter((a) => set.has(a));
}

/**
 * The strict gate. Throws `PolicyViolationError` on ANY non-whitelisted entry, including
 * retired ones. An empty list is valid and means "request nothing" (anonymous direction).
 *
 * Used directly where refusal is always right (an operator-issued embed token, a test).
 * The request path goes through `resolveAttributes` so the transitional mode applies.
 */
export function assertAllowedAttributes(attrs: unknown): AllowedPidAttribute[] {
  if (attrs == null) return [];
  if (!Array.isArray(attrs)) throw new PolicyViolationError(['<not-an-array>']);
  const rejected = attrs.filter((a) => !isAllowedPidAttribute(a)).map((a) => String(a).slice(0, 64));
  if (rejected.length) throw new PolicyViolationError([...new Set(rejected)]);
  const out = canonical(attrs as AllowedPidAttribute[]);
  // A request of nothing but derived attributes is incoherent: it would show the user a
  // wallet prompt that asks for no claim and proves nothing, while the UI calls the
  // result "verified". pseudonym_id supplements a presentation, it cannot be one.
  if (out.length && !requiresWalletPresentation(out)) {
    throw new PolicyViolationError(out.map((a) => a + NEEDS_WALLET_ATTR));
  }
  if (out.length && !isRegisteredSelection(out)) {
    throw new PolicyViolationError(out.map((a) => a + NOT_REGISTERED_TOGETHER));
  }
  return out;
}

/**
 * The non-throwing gate: returns the allowed subset plus what was dropped and why.
 *
 * Two callers need exactly this, for the same reason — something outside this service's control
 * already carries an out-of-scope attribute and refusing would strand a working session:
 *   - the transitional request path (an already-deployed client), and
 *   - a Pro RoomStore handing back a room PERSISTED before the WRP scoping.
 * The result is always NARROWER than the input, never wider.
 */
export function partitionAttributes(attrs: unknown): {
  allowed: AllowedPidAttribute[];
  rejected: string[];
} {
  const list = Array.isArray(attrs) ? attrs : [];
  const keep: AllowedPidAttribute[] = [];
  const rejected: string[] = [];
  for (const a of list) {
    if (isAllowedPidAttribute(a)) keep.push(a);
    else rejected.push(String(a).slice(0, 64));
  }
  let allowed = canonical(keep);
  // Same coherence rule as the throwing gate, degraded instead of refused: if stripping
  // out-of-scope attributes left nothing but derived ones, fall back to fully anonymous
  // rather than emitting a wallet request with no claims.
  if (allowed.length && !requiresWalletPresentation(allowed)) {
    rejected.push(...allowed.map((a) => a + NEEDS_WALLET_ATTR));
    allowed = [];
  }
  // A set the certificate does not list: the largest registered part of it, or nothing.
  if (allowed.length && !isRegisteredSelection(allowed)) {
    const part = (REGISTERED_SELECTIONS ?? [])
      .filter((s) => s.every((a) => allowed.includes(a)))
      .sort((a, b) => b.length - a.length)[0] ?? [];
    rejected.push(...allowed.filter((a) => !part.includes(a)).map((a) => a + NOT_REGISTERED_TOGETHER));
    allowed = [...part];
  }
  return { allowed, rejected: [...new Set(rejected)] };
}

/**
 * The request path's single entry point: apply the whitelist according to the current
 * enforcement mode.
 *
 * Returns the attributes to use plus `rejected` (names only) whenever something was out
 * of scope — non-empty means the caller MUST audit it, in both modes. In strict mode it
 * throws instead, so a caller that forgets to check `rejected` still cannot apply an
 * out-of-scope config.
 */
export function resolveAttributes(attrs: unknown): {
  allowed: AllowedPidAttribute[];
  rejected: string[];
} {
  if (wrpStrict()) return { allowed: assertAllowedAttributes(attrs), rejected: [] };
  return partitionAttributes(attrs);
}

/**
 * Every policy this build knows, for whoever sets instances up (served at /wrp-policies): which
 * purposes exist, what each may ask a wallet, and what stands behind it (`status`). Read by the
 * hosted control plane, which may then select one per instance with EUDI_WRP_POLICY — the same
 * fixed menu, published instead of copied, so an order form cannot offer what no build knows.
 *
 * `own-registration` is not in it: it has no attributes until a party brings its certificate. That
 * this build knows it is said next to the list (`ownRegistration` at /wrp-policies).
 *
 * Says nothing about THIS instance; that is `policyDescriptor()`.
 */
export function policyCatalog() {
  return Object.entries(WRP_POLICIES)
    // The old name of the template points at the same object — listed once.
    .filter(([name, p]) => !(name === 'lhd-buergerservice' && p === WRP_POLICIES['kommune-buergerservice']))
    .map(([name, p]) => {
      const attributes = KNOWN_PID_ATTRIBUTES.filter((a) => p.attributes.includes(a));
      return {
        policyId: name,
        purposeId: p.purposeId,
        purposeText: p.purposeText,
        complianceNote: p.complianceNote,
        status: p.status,
        attributes,
        walletRequestable: attributes.filter((a) => !(DERIVED_ATTRIBUTES as readonly string[]).includes(a)),
        derivedAttributes: attributes.filter((a) => (DERIVED_ATTRIBUTES as readonly string[]).includes(a)),
      };
    });
}

/** Public, cacheable description of this WRP's policy (served at /capabilities). */
export function policyDescriptor() {
  return {
    policyId: activePolicyName(),
    status: ACTIVE.status,
    purposeId: WRP_PURPOSE_ID,
    purposeText: WRP_PURPOSE_TEXT,
    /** The purpose per language where the registration states it in several, else null. */
    purposeTexts: REGISTERED ? { ...REGISTERED.texts } : null,
    complianceNote: WRP_COMPLIANCE_NOTE,
    /** Who fixed purpose and attributes: this source code, or the registrar's certificate. */
    definedBy: ownRegistration() ? 'registration-certificate' : 'source',
    allowedAttributes: [...ALLOWED_PID_ATTRIBUTES],
    /** The sets that may be asked together, or null: any combination (REGISTERED_SELECTIONS). */
    registeredSelections: REGISTERED_SELECTIONS ? REGISTERED_SELECTIONS.map((s) => [...s]) : null,
    defaultSelection: { request: [...DEFAULT_REQUESTED], disclose: [...DEFAULT_DISCLOSED] },
    /**
     * What the REGISTRATION permits, as against what this instance actually asks.
     *
     * Published so the two cannot be confused by a reader, and so a narrowing is
     * falsifiable in the same way `retiredAttributes` makes the whitelist falsifiable: an
     * auditor can see "the registration allows five, this instance asks for two" without
     * access to the deployment. Identical to `allowedAttributes` when EUDI_WRP_NARROW is
     * unset, which is the honest representation of "not narrowed".
     */
    registrationPermits: KNOWN_PID_ATTRIBUTES.filter((a) => ACTIVE.attributes.includes(a)),
    narrowed: wrpNarrowed(),
    walletRequestable: [...WALLET_REQUESTABLE],
    derivedAttributes: [...DERIVED_ATTRIBUTES],
    retiredAttributes: [...RETIRED_ATTRIBUTES],
    regulation: 'EU 2024/1183',
    retention: 'none',
    /** 'strict' refuses an out-of-scope request; 'transitional' narrows it. Either way
     *  nothing outside `allowedAttributes` reaches a wallet — see wrpStrict(). */
    enforcement: wrpStrict() ? 'strict' : 'transitional',
  };
}
