// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Extension seam ("ports") between the open-source core and its modules. The core depends ONLY
 * on these interfaces; concrete implementations are resolved at startup by ../module-loader.
 *
 * Community ships the default implementations (see ./community). A module can provide its
 * own — e.g. a database-backed RoomStore, an audit-trail VerificationSink, or extra
 * SignalingPlugins — without the core importing any module code.
 *
 * These interfaces are the module API, versioned as MODULE_API_VERSION in ./modules. A change
 * that would break an existing module raises that version.
 */
import type { WebSocket } from 'ws';
import type { Room, Participant, Role, Mode } from '../rooms';
import type { LoadedModule } from './modules';

export type { Room, Participant, Role, Mode };

export type JoinResult =
  | {
      room: Room;
      participant: Participant;
      resumed: boolean;
      /** On resume, was there still an OPEN socket on this participant — i.e. was the seat
       *  taken over by a second tab? Then the old tab must learn of it and stop reconnecting,
       *  otherwise the two keep reclaiming the seat from each other in turn. */
      replaced?: WebSocket;
      /** The seat was reclaimed via the invitation rather than newly occupied (see
       *  `reclaimRole`). The participant is reset to unverified in the process. */
      reclaimed?: boolean;
      /** A guest whose connection was gone and whose place the newcomer took. They are no
       *  longer in the room: what their seat held must end. */
      evicted?: Participant;
    }
  | { error: 'full' };

export interface JoinOptions {
  /** Scheduled call: the role comes from the signed invitation, not from arrival order.
   *  The invitation therefore IS the role — whoever holds the guest link,
   *  may reclaim the guest seat even after losing their tab, mid-call included.
   *  Only set once the invitation has already been verified. */
  reclaimRole?: Role;
  /** How this person came to the room, as the client says: `creator` opened it, `invited` followed
   *  a link. A link never makes its holder the host — a guest who arrives while the host is away
   *  (longer than the grace period) waits as a guest instead of finding the setup form — and the
   *  creator gets the host seat back. Absent (older clients, embeds): first to arrive hosts. */
  arrival?: 'creator' | 'invited';
  /** More than two only where the host ticked "Gruppenanruf" (room.openRoom): a forwarded link
   *  otherwise let a third person into what the host had set up as a private 1:1 call. */
  groupOnlyIfOpen?: boolean;
}

export interface Located {
  room: Room;
  participant: Participant;
}

/**
 * Where room/participant state lives. Community: in-memory (rooms.ts).
 * Pro could back this with a database for persistence/HA. Methods mirror the current
 * in-memory module and stay synchronous to preserve the core's control flow.
 */
export interface RoomStore {
  join(roomId: string, ws: WebSocket, clientId: string, maxParticipants?: number, opts?: JoinOptions): JoinResult;
  /** All other participants in the room (mesh peers). */
  peersOf(room: Room, p: Participant): Participant[];
  /** Back-compat: the single other participant, if any. */
  peerOf(room: Room, p: Participant): Participant | undefined;
  findByPeerId(room: Room, peerId: string): Participant | undefined;
  findBySession(sessionId: string): Located | undefined;
  findByWs(ws: WebSocket): Located | undefined;
  remove(room: Room, p: Participant): void;
  /**
   * How many rooms are currently held — what a restart would destroy. Read by `GET /health`
   * so a rollout can wait for a quiet moment per instance.
   *
   * OPTIONAL, so a Pro build compiled against an earlier version of this port still satisfies
   * the interface (same reasoning as `VerificationEvent.purposeId`). A store that does not
   * implement it reports "unknown" rather than zero — claiming zero would tell a rollout it is
   * safe to restart precisely when it cannot know.
   */
  activeCount?(): number;
  /** Of those, how many hold a call — two participants or more. OPTIONAL in the same way; a store
   *  without it is read by its rooms (`activeCount`), the cautious reading. */
  activeCalls?(): number;
  /** Whether a room with this id is open right now. OPTIONAL like activeCount; without it the
   *  callers that need it (the ad-hoc wallet pass) refuse rather than assume. */
  has?(roomId: string): boolean;
  /** Whether that room has a host who met the host list (`admitted`). OPTIONAL like `has`; without
   *  it an instance with a host list signs no pass for an ad-hoc room. */
  hasAdmittedHost?(roomId: string): boolean;
}

/**
 * A verification lifecycle event. Carries only claim KEYS, never PID VALUES — the
 * privacy guarantee that holds in logs also holds here.
 *
 * The `credential-*` types cover in-call credential requests (Pro, see
 * src/credential-requests.ts): `role`/`clientId` identify the TARGET (the participant
 * asked to present), `requestedBy` the requesting host, `credentialId` the catalog entry.
 */
export type VerificationEventType =
  | 'verified' | 'verification-failed'
  | 'credential-requested' | 'credential-presented' | 'credential-declined'
  | 'credential-failed' | 'credential-expired' | 'credential-cancelled';

export interface VerificationEvent {
  type: VerificationEventType;
  at: string;          // ISO-8601 timestamp
  roomId: string;
  role: Role;
  clientId: string;
  attrs: string[];     // attributes the participant was asked to present
  claimKeys: string[]; // keys actually presented (values withheld by design)
  credentialId?: string;  // in-call requests: catalog credential id
  requestedBy?: string;   // in-call requests: clientId of the requesting host
  /** The WRP purpose this presentation was bound to (see ../wrp-policy). Purpose
   *  binding is what makes the attribute whitelist defensible, so the trail records it
   *  alongside the attribute types. Optional for backwards compatibility with a Pro
   *  build compiled against an earlier version of this port. */
  purposeId?: string;
  /** Which credential format the wallet actually presented (`mso_mdoc`,
   *  `dc+sd-jwt`) and via which profile. For evidence purposes: which trust path applied?
   *  Optional — not every response allows this to be determined. */
  credentialFormat?: string;
  profileId?: string;
}

/**
 * Where verification events go. Community: no-op. Pro: an audit trail
 * (who verified what, when) with compliance export — the first planned Pro feature.
 */
export interface VerificationSink {
  record(ev: VerificationEvent): void | Promise<void>;
}

export interface JoinContext { roomId: string; role: Role; clientId: string; resumed: boolean; }
export interface ReadyContext { roomId: string; mode: Mode; }
export interface HangupContext { roomId: string; role: Role; clientId: string; reason: 'hangup' | 'decline' | 'left';
  /** When it ended for this person, in ms since 1970. For `left` that is when their connection
   *  closed, up to a grace window earlier than now. Optional: older cores do not send it. */
  endedAt?: number;
}

/**
 * Optional hooks into the signaling lifecycle. Every method is optional and best-effort:
 * a throwing/rejecting hook is logged and swallowed — it must never break signaling.
 */
export interface SignalingPlugin {
  name: string;
  onJoin?(ctx: JoinContext): void | Promise<void>;
  onVerified?(ev: VerificationEvent): void | Promise<void>;
  onReady?(ctx: ReadyContext): void | Promise<void>;
  onHangup?(ctx: HangupContext): void | Promise<void>;
}

/**
 * Qualified remote signing (QES) at a trust service provider via the CSC API v2 — the
 * `qes-csc` capability. **Pro only, and deliberately without a Community implementation:** the
 * signing flow lives in the module @whosit/qes-csc under the commercial licence. The core merely asks whether a signer
 * is present; without one it never advertises CSC/QTSP providers (enabledFeatures() in
 * ../server.ts), so the AGPL edition cannot claim a capability it does not have.
 *
 * The shape follows CSC API v2 `signatures/signHash`: the browser builds the PAdES signed
 * attributes (public/qes/pades.js) and hashes them; only the HASH goes to the QTSP, never the
 * document. The authorisation (`sad`) comes from the QTSP's own OAuth flow, in which the signer
 * authenticates to the QTSP directly — this server never sees their credentials.
 *
 * Phase 6. Until then the qes-csc module registers a placeholder that refuses with
 * `NotYetAvailable`. When the real flow lands, the HTTP route that calls `signHash` must be
 * bound to a verified participant's session — a signing endpoint reachable without that would
 * sign for anyone.
 */
export interface QualifiedSigner {
  /** Signature provider kinds this signer serves (see ../signature-providers). */
  kinds: Array<'csc'>;
  signHash(req: QualifiedSignRequest): Promise<QualifiedSignResult>;
}

export interface QualifiedSignRequest {
  /** Id of the `csc` entry in the signature provider list. */
  providerId: string;
  /** Base64 hashes of the signed attributes, one per document. */
  hashes: string[];
  /** OID of the hash algorithm, e.g. 2.16.840.1.101.3.4.2.1 for SHA-256. */
  hashAlgorithmOid: string;
  /** The QTSP's signing credential and the Signature Activation Data from its OAuth flow. */
  credentialId: string;
  sad: string;
}

export interface QualifiedSignResult {
  /** Base64 raw signature values, same order as `hashes`. */
  signatures: string[];
  /** Base64 DER certificate chain of the signing certificate, leaf first. */
  certificateChain: string[];
}

/**
 * Certificates for signing keys that live on the participant's DEVICE — the `qes-device`
 * capability. **Pro only, no Community implementation**, for the same reason as
 * `QualifiedSigner`.
 *
 * The model is the one a QTSP will follow once it certifies wallet-held keys: the key pair is
 * generated in the phone's secure element (Secure Enclave / StrongBox) and never leaves it; the
 * certificate authority identifies the holder ONCE — here through the PID they just presented
 * in this call — and certifies the public key. Every signature afterwards happens on the device,
 * behind biometrics, with no further call to anyone.
 *
 * The core's part is deliberately narrow: it decides WHO may ask (a participant verified in this
 * call, over their own signalling connection) and hands over the names the verifier reported.
 * The issuer decides everything else. It must never take the subject from the CSR: a CSR is
 * written by the client, the PID was checked by the verifier.
 */
export interface CertificateIssuer {
  issue(req: CertificateRequest): Promise<IssuedCertificate>;
}

export interface CertificateRequest {
  /** DER PKCS#10, signed with the device key — the proof that the requester holds it. */
  csrDer: Uint8Array;
  /** From the PID this participant presented in this call — never from the CSR. */
  subject: { givenName: string; familyName: string };
}

export interface IssuedCertificate {
  /** Base64 DER, leaf first, then the issuing CA. */
  certificateChain: string[];
}

/**
 * A signature provider a module contributes to GET /signature-providers. `module` is the file
 * in `clientAssetsDir` that implements it in the browser; the client loads it from there, so the
 * code never ships with the AGPL client.
 */
export interface ContributedSignatureProvider {
  id: string;
  kind: 'device-local';
  label: string;
  maxLevel: 'B-B' | 'B-T' | 'B-LT' | 'B-LTA';
  module: string;
  /** Where to get the app this provider needs (App Store / TestFlight), shown to those without it. */
  appUrl?: string;
}

/**
 * A wallet presentation OUTSIDE a call, for a module (a form, a delivery, a receipt). The core
 * keeps the rules: only attributes the instance's WRP policy permits, exactly those asked for,
 * zero retention at the verifier, values handed to the module once and then dropped, the record
 * without values (implementation: ../presentations).
 */
export interface PresentationPort {
  /** What this instance may ask a wallet for at all — offer nothing else to a form builder. */
  allowedAttributes(): string[];
  /** Start one. Refuses (throws) an attribute the policy does not permit. `origin` is the public
   *  origin the verifier calls back (ModuleContext.publicOrigin); `returnUrl` where a wallet on
   *  the same device sends the browser afterwards. */
  start(req: { attrs: string[]; origin: string; returnUrl?: string }): Promise<PresentationStart>;
  /** A further credential from the instance's catalog (../credential-catalog) instead of PID
   *  attributes — e.g. a driving licence for a form. Refuses an id the catalog does not hold.
   *  Optional, so a module checks for it (cores before 2026-11-02 do not have it). */
  startCredential?(req: { credentialId: string; origin: string; returnUrl?: string }): Promise<PresentationStart>;
  /** Its state. `ok` carries the claims and is answered ONCE — afterwards `unknown`. */
  poll(id: string, secret: string): PresentationState;
  /** Give up on it (the person left); purges the verifier session. */
  cancel(id: string, secret: string): void;
}

export interface PresentationStart {
  id: string;
  /** Required to poll; keep it with the person's session, never in a URL the verifier sees. */
  secret: string;
  /** Same-device link and the QR code content for another device. */
  uri: string;
  crossDeviceUri: string;
  expiresAt: string;
}

export type PresentationState =
  | { state: 'pending' | 'failed' | 'expired' | 'unknown' }
  | {
      state: 'ok';
      /** The attributes that were asked for. */
      attrs: string[];
      /** Canonical claim keys (given_name, family_name, birth_date, address, …) → values; only
       *  attributes from `attrs`, and only those the wallet actually presented. */
      claims: Record<string, unknown>;
      at: string;
      format?: string;
      profileId?: string;
      /** For startCredential: the catalog credential; `claims` are keyed by its claim keys. */
      credential?: string;
    };

/** The instance's staff links (EUDI_STAFF_SECRET, ../staff-token) for a module's own staff
 *  pages. Without a secret there are no staff links: `active()` is false and every token fails —
 *  a module must then keep its staff pages closed, not open. */
export interface StaffPort {
  active(): boolean;
  verify(token: unknown): { ok: true; label: string } | { ok: false };
}

/**
 * Scheduled calls (`planned-invites`, ../invite-token) for a module — the same two links "Termin
 * planen" makes: one for the host, one for the guest, for one fresh room, valid from shortly
 * before the start until a while after the end. Window, duration and the WRP check on the
 * attributes are the core's (the same rules as POST /invite); the module decides only WHO may ask
 * for an appointment (e.g. a calendar holding a key it issued) — it never sees the instance's
 * invite secret.
 */
export interface InvitePort {
  /** Whether this instance can issue scheduled calls at all (no invite secret: no). */
  available(): boolean;
  /** Mint the pair. Throws an `InviteRefused` (as an Error with `code`) when the core says no. */
  issue(req: InviteRequest): InviteIssued;
  /**
   * Withdraw a scheduled call: both its links stop working at once, for good. For a cancelled
   * appointment, and for the old links of a moved one. Idempotent. Throws with `code`
   * 'not-planned' for a room id that is not a scheduled call's, 'unavailable' when the list
   * cannot be written. Optional: cores before 2026-12-09 do not have it.
   */
  revoke?(room: string): void;
}
export interface InviteRequest {
  /** ISO-8601. */
  start: string;
  end: string;
  mode?: Mode;
  /** What the guest presents; what the host discloses. Semantic attribute keys, checked against
   *  the instance's WRP policy. Absent: the instance's default. */
  requestedAttrs?: string[];
  disclosedAttrs?: string[];
  /** The public origin the links point at (ModuleContext.publicOrigin of the request). */
  origin: string;
}
export interface InviteIssued {
  room: string;
  /** Opens the call as its host. Keep it with the organiser; it never belongs in an invitation. */
  hostUrl: string;
  /** What the guest gets. */
  guestUrl: string;
  /** From when and until when the links work (ISO-8601). */
  opensAt: string;
  expiresAt: string;
  mode: Mode;
  requestedAttrs: string[];
  disclosedAttrs: string[];
}
/** `code`: 'unavailable' | 'invalid start/end' | 'start out of range' | 'duration too long' | a
 *  WRP policy code (then `rejected` names the attributes). */
export interface InviteRefused extends Error { code: string; rejected?: string[]; }

/**
 * Something a module offers to do WITH a participant DURING a call — send a form, have a document
 * signed. The host picks it from the call's "Aktionen" menu; the guest agrees and gets the
 * module's page in a panel over the call, with a one-time token in its address
 * (`?ruf=<token>`). The page exchanges the token (CallPort.redeem) for the guest's identity as
 * verified IN THIS CALL — no second wallet presentation — and reports back when it is done
 * (CallPort.done); the host is told. The same page serves the case without a call, where the
 * module asks the wallet itself (PresentationPort). Implementation: ../call-actions.
 */
export interface ModuleAction {
  /** Unique within the module. */
  id: string;
  /** The host's menu entry, e.g. "Formular senden". */
  label: string;
  /** What the host picks from right now (e.g. the published forms). Empty: not offered. `attrs`
   *  are the PID attributes the choice would take from the call. */
  choices(): ActionChoice[] | Promise<ActionChoice[]>;
  /** The page the guest's panel opens, relative to the instance (e.g. /formular/f/abc). */
  path(choiceId: string): string;
  /** A credential request instead of a page: the choices are catalog credential ids, and the
   *  core runs its own in-call credential flow (consent, wallet, result for the host). */
  credential?: boolean;
}
export interface ActionChoice { id: string; label: string; attrs: string[]; }

/** The call side of an action, for a module's routes. */
export interface CallPort {
  /** Exchange the token from the panel's address — once — for the guest's identity: only
   *  attributes the guest presented in this call AND the chosen action needs, and only while the
   *  guest is still in the call. Null otherwise. */
  redeem(token: string): CallIdentity | null;
  /** The action is finished; the host sees `summary` (no personal data — an entry number). */
  done(token: string, info?: { summary?: string }): boolean;
  /**
   * A line above the picture for what the action started — "Form · page 2 of 3" — that host and
   * guest see until it is cleared or one of the two leaves. Ask for it after `redeem` and before
   * `done`, and keep the result: it stays usable after the panel has closed. The others in the
   * call do not see it. Null: unknown token, not redeemed, or already done.
   * Optional: cores before 2026-12-26 do not have it.
   */
  status?(token: string): ActionStatus | null;
}
/** One action's line in the call. Kept in memory: a restart of the instance ends the call too. */
export interface ActionStatus {
  /**
   * Show or change the line; writing the same one again sends nothing. Plain text as it stands in
   * the page: `label` (40 characters) says what it is, `text` (80) how it stands. `active` marks
   * something that goes on. `guestPath` is a page of the module's (`/…`, on this instance) that
   * opens in a new window — for the guest only; the host is not sent it.
   * False: nothing to show, or host or guest has left — then it never works again.
   */
  set(line: { label: string; text: string; active?: boolean; guestPath?: string }): boolean;
  clear(): void;
}
export interface CallIdentity {
  claims: Record<string, unknown>;
  attrs: string[];
  /** When the guest was verified in the call. */
  at: string;
  action: string;
  choice: string;
  /**
   * The call's room id — the same `roomId` the SignalingPlugin hooks get — so that what the
   * action starts can follow the call (`onHangup`). Whoever holds it can address the room: keep
   * it in memory or store a digest, never in a page, a log line or a record shown to anyone.
   * Optional: cores before 2026-12-15 do not send it.
   */
  room?: string;
}

/**
 * The host sign-in (an instance with a host list, ../host-gate and ../host-session) for a module
 * that offers another way to sign in — a passkey, say. The wallet stays the only way ONTO the
 * list: a module can only tell who a signed-in tab is, and admit a person who is on the list NOW.
 * Names are normalised as the list keeps them (lower case, single spaces).
 */
export interface HostPort {
  /** Whether this instance has a host list at all. Without one there is nothing to sign in to. */
  active(): boolean;
  /**
   * The list entry a tab's host session (the token in its sessionStorage) admits, or null — with
   * HOW and WHEN it signed in: `via` is `wallet` or `module:<id>`, `signedInAt` epoch ms. A module
   * that lets a host set up a new way in (a passkey) asks for a fresh `wallet` sign-in.
   */
  whoIs(sessionToken: unknown): { familyName: string; givenName: string; via: string; signedInAt: number } | null;
  /**
   * Admit this person: a fresh host session for the tab, as a wallet sign-in gives (marked
   * `module:<id>`) — or null when the person is not on the list (any more), and for a module that
   * does not offer a sign-in (`hostSignIn`) or whose feature is off. Written to the audit trail.
   */
  admit(familyName: string, givenName: string, via: string): string | null;
}

/** A further way to sign in as host, linked from the core's sign-in card (`label`, e.g.
 *  "Mit Passkey anmelden") beside the wallet button and, once signed in, next to "Abmelden"
 *  (`manageLabel`). The core adds `?zurueck=<the page's path and query>` so the module can send
 *  the tab back.
 *
 *  - `hint`: one line under the sign-in buttons — what this way is for and how one gets it.
 *  - `offer`: shown for ten minutes after a WALLET sign-in in this tab, until dismissed: `text`
 *    and a link (`label`) to `path` — e.g. "create a passkey now". Not after this module's own
 *    sign-in, and not on a device that carries `deviceMark`.
 *  - `deviceMark`: a localStorage key (`whosit-…`) the module's page sets on this origin when the
 *    device has what this way needs (a passkey made here). Only a convenience for the layout —
 *    with it the link is the card's emphasised button and the offer stays away; it admits nothing. */
export interface HostSignInLink {
  label: string;
  path: string;
  manageLabel?: string;
  hint?: string;
  offer?: { text: string; label: string };
  deviceMark?: string;
}

/**
 * A page a module shows after a call — a question, a thank-you, a next step. The core shows it
 * under the end message of a call that really started, in a frame, with a one-time ticket in its
 * address (`<path>?t=<ticket>`; in the native app also `&app=1`). Not in an embedded call: the
 * page that embeds it owns its end. Not after a call that was refused, declined or broken off by
 * a failed check — only after one that was held and then ended.
 *
 *   path    the page, on this instance (e.g. /after/). The core links nothing else.
 *
 * The page may tell the frame its height: `parent.postMessage({ type: 'after-call:height',
 * height }, origin)`. Its ticket it exchanges through `ModuleContext.afterCall`. One module's page
 * at a time: when two modules offer one, the first loaded wins and the loader says so.
 */
export interface AfterCallPage {
  path: string;
}

/**
 * Content a module adds to the start of a call: before anybody has identified themselves, when a
 * guest who only got a link wonders what this is. The core imports the script (an ES module, from
 * the module's browser files) and hands it two places of its page:
 *
 *   panel   in the side column, below the core's own points; wide screens only
 *   hint    one row below the head of the page; narrow screens only, where the side column is not
 *           beside the form but below it. While something is in it, the card with the core's own
 *           points is not shown there: `benefits()` returns them, to be shown where the hint leads
 *
 *   script  a path on this instance, e.g. /modules/<id>/panel.js. It exports
 *           `mount({ panel, hint, benefits, facts })`, which may return
 *           `{ update(facts), close() }`.
 *   facts   { role: 'host' | 'guest', locale, brand, verifier, callAudio } — what the page shows
 *           anyway; nothing about a person, no room.
 *   update  when the facts may have changed; may be async. It can come more than once with the
 *           same facts.
 *   close   when the start is over: what the module laid over the page has to go then. The start
 *           can come back (the guest leaves before the call): `update` follows, and a later
 *           `close`.
 *
 * Until the script has loaded, and if it fails, the page stays as it is without a module. Not in
 * an embedded call (that page is the embedder's) and not in the native app. One module's panel at
 * a time: when two offer one, the first loaded wins and the loader says so.
 */
export interface StartPanel {
  script: string;
}

/**
 * What an after-call ticket stands for — the call, never the person: no name, no room, no
 * address, no time of day.
 */
export interface AfterCallFacts {
  /** caller = the host, callee = a guest. */
  role: Role;
  mode: Mode;
  /** This participant presented to a wallet in the call, rather than taking part anonymously. */
  wallet: boolean;
  /** More than two people took part. */
  group: boolean;
  /** From the start of the call until this participant's call ended (or until now, while it has
   *  not), in whole tens of seconds. */
  seconds: number;
  /** The day the call started, UTC: YYYY-MM-DD. */
  day: string;
}

/** The after-call ticket, for a module's routes. Tickets are held in memory for a day. */
export interface AfterCallPort {
  /** What the ticket stands for, without spending it. Null for an unknown, spent or expired one. */
  check(ticket: string): AfterCallFacts | null;
  /** The same, once — the ticket is spent: one answer per participant and call. */
  redeem(ticket: string): AfterCallFacts | null;
}

/**
 * A function of a module that needs to HEAR the call — subtitles, for example. A call is
 * end-to-end encrypted between the participants and the server hears nothing; this is the one
 * deliberate exception, and the core keeps its rules (implementation: ../call-audio):
 *
 *  - Audio flows only while EVERY participant of the call has agreed, in the core's own dialog,
 *    with the module's `consent` text. Somebody joins: it pauses at once until they agreed too.
 *  - Each page sends its own microphone only, as speech (16 kHz mono), and nothing while muted.
 *  - It is shown to everybody for as long as it runs, and anybody can end it with one press.
 *  - Whoever withdraws their agreement ends it for all, and the module must delete what it has
 *    (`close('withdrawn')`).
 *  - The core stores no audio and logs none; what the module does with it is the module's to answer
 *    for — `consent` has to say it.
 */
export interface CallAudioFunction {
  /** Unique within the module. */
  id: string;
  /** Its name in the menu, the dialog and the indicator, e.g. "Untertitel". At most 40 characters. */
  label: string;
  /** What happens with what is said: where it goes, what comes of it, how long it is kept. Plain
   *  text of at most 600 characters, shown before anybody agrees; empty or longer, and the function
   *  is not offered. Read at every start and once more right before `open`, so that it can follow
   *  the module's settings: whatever it says must be true for a run opened at that moment. */
  consent: string | (() => string);
  /** `label` and `consent` in other languages (key: ISO 639-1; both above are German). Agreeing
   *  means understanding: without an entry the page shows the German text. */
  translations?: Record<string, { label: string; consent: string }> | (() => Record<string, { label: string; consent: string }>);
  /** Something remains after the call (a document, a file). The dialog says so, asks for the
   *  name to appear there, and offers to withdraw and delete, not only to stop. */
  keeps: boolean;
  /** Who may start it: the host, or anybody in the call. Default: the host. A function only the
   *  host may start ends when the host leaves. */
  startBy?: 'host' | 'anyone' | (() => 'host' | 'anyone');
  /** Show it at the top of the call as well, not only under "Aktionen": to whoever may start it, and
   *  while it runs to everybody. With `captionLanguages` each can pick theirs right there. Nothing
   *  starts without the question to everybody. Default: no. */
  atTop?: boolean | (() => boolean);
  /** Languages (ISO 639-1) a participant can choose to read captions in, besides the spoken one.
   *  Only for a function that sends captions. */
  captionLanguages?: () => string[];
  /** At most this many different languages at once in one call. Default 5. */
  maxCaptionLanguages?: number;
  /** Whether it can be started now (set up, switched on). Default: yes. */
  available?(): boolean;
  /** Everybody agreed. Throws when it cannot start; everybody is told. */
  open(session: CallAudioSession): CallAudioSink | Promise<CallAudioSink>;
}

/** Someone who agreed. `id` is stable for this function's run and says nothing outside it. */
export interface CallAudioSpeaker {
  id: string;
  role: 'host' | 'guest';
  /** The name they gave for the document (`keeps`); otherwise the name shown in the call. May be
   *  empty: an anonymous participant who gave none. */
  name: string;
  /** A wallet vouched for them in this call, and `name` is the name it gave — not another one they
   *  typed. */
  wallet: boolean;
  /** When they agreed (epoch ms). */
  agreedAt: number;
}

/** The core's side of a run. */
export interface CallAudioSession {
  /** Everybody who has agreed so far, including those who have left. While `open` is working:
   *  those who had agreed when it was called. */
  speakers(): CallAudioSpeaker[];
  /** The caption languages chosen right now — `onLanguages` of the sink says when it changes. */
  languages(): string[];
  /** Show a line of text to everybody in the call; `translation` adds a language to a line sent
   *  before and reaches those who chose it. */
  caption(line: { speaker: string; line: number; text: string }): void;
  translation(line: { speaker: string; line: number; texts: Record<string, string> }): void;
  /** Give one participant a page of this instance, shown during and after the call (`label`, e.g.
   *  "Notizen öffnen"). `key` goes into the address's fragment, which no server sees. */
  link(speaker: string, link: { label: string; translations?: Record<string, string>; path: string; key: string }): void;
  /** The function cannot go on; everybody is told. The sink gets `close('failed')`. */
  fail(): void;
}

/** The module's side of a run. No call is made after `close` — but one: where something was kept
 *  (`keeps`), `close('withdrawn')` can still follow an earlier `close`, for as long as the call
 *  lasts. */
export interface CallAudioSink {
  /** Speech of one participant: 16 kHz, mono, signed 16 bit little endian. `at` is the time of its
   *  end in ms since the run began — nothing arrives while somebody is muted or it is paused. */
  audio(speaker: string, pcm: Buffer, at: number): void;
  /** Somebody agreed later, or while `open` was still working, and is now part of it. */
  joined?(speaker: CallAudioSpeaker): void;
  /** Somebody left the call. */
  left?(speaker: string): void;
  onLanguages?(languages: string[]): void;
  /**
   * It is over. `ended`: the call ended; `stopped`: somebody stopped it, or a newcomer did not
   * agree; `failed`: see CallAudioSession.fail; `withdrawn`: somebody took their agreement back —
   * now, or after it had already been closed for another reason: everything this run produced has to
   * be deleted, including what was linked. Throw or reject when that did not work: people are told
   * that it is deleted only once this is done, and it can be called again.
   */
  close(reason: 'ended' | 'stopped' | 'failed' | 'withdrawn'): void | Promise<void>;
}

/** What a module's routes get from the core. */
export interface ModuleContext {
  presentations: PresentationPort;
  staff: StaffPort;
  /** The origin the outside world reaches this instance at (proxy headers or PUBLIC_URL). */
  publicOrigin(req: import('http').IncomingMessage): string;
  /** A directory for this module's own files, under the instance's data volume. Created. */
  dataDir: string;
  /** The operator's brand name, or null on whosit itself — for page titles. */
  brandName: string | null;
  /** Actions in a call (ModuleAction): exchange the panel's token, report done. */
  calls: CallPort;
  /** Scheduled calls (InvitePort). Optional: cores before 2026-12-08 do not have it. */
  invites?: InvitePort;
  /** The host sign-in (HostPort). Optional: cores before 2026-12-15 do not have it. */
  hosts?: HostPort;
  /** The key the core counts a client under for its rate limits (the address the proxy saw, an
   *  IPv6 /64) — for a module's own limits. Optional: cores before 2026-12-15 do not have it. */
  clientKey?(req: import('http').IncomingMessage): string;
  /** Origins that may frame this instance's pages besides itself — the native app's bundle
   *  origin(s), whose call screen opens an action's page in a panel. For `frame-ancestors`. */
  frameOrigins: string[];
  /** The after-call ticket (AfterCallPort). Optional: cores before 2026-12-22 do not have it. */
  afterCall?: AfterCallPort;
}

/**
 * HTTP routes a module adds. The core mounts the router under `/modules/<id>/` and under each of
 * the module's `clientAliases`, after its browser files and only while one of its features is on.
 * A module may only add: the core's own routes come first and cannot be shadowed.
 */
export type ModuleRoutes = (router: import('express').Router, ctx: ModuleContext) => void;

/** The pluggable pieces the server resolves once at startup. A module's `register()` returns a
 *  subset of these; the loader merges all modules into one. */
export interface Extensions {
  roomStore: RoomStore;
  verificationSink: VerificationSink;
  plugins: SignalingPlugin[];
  /** Capability ids the loaded modules bring — from their manifests (see ./modules). */
  enabledFeatures: string[];
  /** Qualified remote signing — only a module provides one. Optional, so a module build
   *  compiled against an earlier version of this port still satisfies the interface. */
  qualifiedSigner?: QualifiedSigner;
  /** Certificates for device-held signing keys (`qes-device`). Optional, as above. */
  certificateIssuer?: CertificateIssuer;
  /** Signature providers a module adds; offered only while their feature is enabled. */
  signatureProviders?: ContributedSignatureProvider[];
  /** Directory of browser files a module ships, served under /modules/<id>/ (and its aliases). */
  clientAssetsDir?: string;
  /** HTTP routes the module adds (see ModuleRoutes). Optional — an addition, not a change. */
  routes?: ModuleRoutes;
  /** Actions in a call (see ModuleAction). Optional. */
  actions?: ModuleAction[];
  /** A further way to sign in as host (see HostSignInLink, HostPort). Optional. */
  hostSignIn?: HostSignInLink;
  /** A page after the call (see AfterCallPage, AfterCallPort). Optional. */
  afterCall?: AfterCallPage;
  /** Content at the start of a call (see StartPanel). Optional. */
  startPanel?: StartPanel;
  /** Functions that need to hear the call (see CallAudioFunction). Optional. */
  callAudio?: CallAudioFunction[];
  /** The catalog of further credentials a host may request (../credential-catalog) — only a
   *  module provides one (@whosit/nachweise); entries are validated on every read. */
  credentialCatalog?: () => unknown[];
  /** The loaded modules — set by the loader, not by a module. */
  modules?: LoadedModule[];
}
