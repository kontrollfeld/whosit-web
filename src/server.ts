// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * EUDI-verified WebRTC PoC — signaling server.
 *
 * Flow:
 *   1. Two browsers join the same room over WebSocket (caller = first, callee = second).
 *   2. Each gets its own EUDIPLO verifier offer (QR) asking for PID given_name + family_name.
 *   3. The wallet presents → EUDIPLO POSTs the result to /webhook/:sessionId.
 *   4. Once BOTH participants are verified, the server sends `ready`; the caller
 *      creates the WebRTC offer. SDP/ICE are relayed peer-to-peer through this server.
 *   5. Media (A/V) and a chat DataChannel then flow directly P2P between the browsers.
 */
import 'dotenv/config';
import './log-time'; // before anything logs: every line carries its time
import path from 'path';
import http from 'http';
import { randomUUID, createHash, timingSafeEqual, createHmac } from 'crypto';
import express from 'express';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

import fs from 'fs';
import { readBranding, brandHtml } from './branding';
import { readOperatorPages, holdsDataDir, isOperatorFile, resolveOperatorPage, resolveOperatorHome, availableMedia, OPERATOR_PAGES,
  readImprint, renderImprint, resolveOperatorSitePath, resolveOperatorRedirect, resolveOperatorNotFound } from './operator-pages';
import { readOperatorUi } from './operator-ui';
import { readPrivacy, renderPrivacy, type PrivacyFacts } from './privacy-notice';
import { createVerifierOffer, confirmedPresentation, ensureVerifierConfig, verifierConfigId, isVerificationSuccess, failureLogSuffix, verifierTenantId, isDefaultVerifierTenant, verifierHost, verifierGet, registeredPidConfigIds } from './eudiplo';
import { refreshVerifierStatus, type StatusSources } from './verifier-status';

import { relyingParty, relyingPartyWarning, testInstance } from './relying-party';

/** This instance's brand — null when unbranded, in which case all branding is a no-op. */
const BRANDING = readBranding();
const OPERATOR = readOperatorPages();
/** Who the wallet will show as asking, against whose name the page carries (see
 *  ./relying-party). Computed once: both inputs are environment variables. */
const RELYING_PARTY = relyingParty(BRANDING?.name);
/** Null unless the operator marked this instance as a test (EUDI_TEST_INSTANCE). */
const TEST_INSTANCE = testInstance(RELYING_PARTY);
import { buildDcql, selectedProfiles, profilesFor, normalizeClaims, missingClaims, detectPresentedProfile, pidConfigId as configId, type SemanticAttr, type CredentialProfile } from './credential-profiles';
import { buildTransactionData, bindingSupported, bindingEnabled, normalizeFingerprint, sdpMatchesBinding, type TransactionDataEntry } from './channel-binding';
import {
  resolveAttributes, partitionAttributes, PolicyViolationError, policyDescriptor,
  isDerived, requiresWalletPresentation, wrpStrict, WRP_PURPOSE_ID,
  activePolicyName, assertPolicyOrExit, assertNarrowOrExit, ALLOWED_PID_ATTRIBUTES, policyCatalog,
  HOST_NAME_ATTRIBUTES, WIDEST_REQUEST, OWN_REGISTRATION,
} from './wrp-policy';

// Very early, before any server is built: an unknown policy name must not end in a silent
// fallback to the default registration.
assertPolicyOrExit();
// And a narrowing must fit the policy it narrows. Same reasoning, one step further in: an
// attribute the operator believes they configured but that the policy does not permit would
// simply never be requested, and nothing would point at the variable.
assertNarrowOrExit();
import { recordAudit, setAuditForwarder } from './audit';
import { initUsage, callStarted, participantLeft, usageTotals } from './usage';
import { derivePseudonym, auditHash } from './pseudonym';
import { mayHost, hostGateActive, hostGateSize, assertHostGateOrExit } from './host-gate';
import { mintHostSession, hostSessionAdmits, hostSessionEntry } from './host-session';
import { staffGateActive, verifyStaffToken } from './staff-token';
import { fromProxy } from './proxy-secret';
import { rateLimit, rateLimitFromEnv, clientIp, limitKey } from './rate-limit';
import { appPagePolicy } from './csp';

// A configured host gate must also be ABLE to work. If this instance's policy permits no
// name, there would be nothing to compare and nobody would ever get through — an unusable
// instance whose reason is written nowhere. A policy that requests the whole PID as `pid_all`
// does yield the names (HOST_NAME_ATTRIBUTES).
assertHostGateOrExit(HOST_NAME_ATTRIBUTES.length > 0);
import type { Room, Participant, Role, Mode } from './rooms';
import { linkPair, isLinked, isMode, clientModes, pageProtocol, PROTOCOL, MIN_PAGE_PROTOCOL, hasFreeSeat } from './rooms';
import { loadExtensions } from './module-loader';
import { communityRoomStore, noopVerificationSink } from './core/community';
import type { Extensions, ModuleContext, SignalingPlugin, VerificationEvent, VerificationEventType } from './core/ports';
import { presentationPort, handlePresentationWebhook } from './presentations';
import { createRun, runById, runsOf, endRun, panelPath, redeem as redeemRun, finish as finishRun, sweepRuns, statusOf, statusesOf, endStatusesOf, type ActionRun } from './call-actions';
import { ticketFor, callLeft, checkTicket, redeemTicket, sweepTickets } from './after-call';
import { createCallAudio, describeAll as describeCallAudio } from './call-audio';
import { catalogEntry, publicCatalog, publicEntry, buildCatalogDcql, extractCatalogClaims, hasMandatoryClaims, claimKey, loadCatalog, credentialTypes, setCatalogSource, catalogConfigId } from './credential-catalog';
import { createRequest, requestBySession, requestById, hasPending, openRequestsInvolving, finishRequest, isFinished, type CredentialRequest } from './credential-requests';
import { purgeVerifierSession } from './verifier-session';
import { createPairing, joinPairing, pairingOfOwner, pairingOfPhone, endPairing } from './device-pairing';
import { COMMUNITY_FEATURE_IDS, parseFeaturesOff } from './core/features';
import { configuredEdition, effectiveEdition, promoAllPro } from './core/edition';
import { verifierMode, NEEDS_VERIFIER } from './core/verifier-mode';
import { assertProductionConfig } from './core/startup-checks';
import { buildTerminPass, walletPassConfigured } from './wallet-pass';
import { publicSignatureProviders } from './signature-providers';
import {
  inviteConfigured, isPlannedRoomId, mintInvitePair, newPlannedRoomId, verifyInvite,
  verifyInviteForRoom, type InvitePayload,
} from './invite-token';
import { revokeRoom } from './invite-revocations';

/**
 * Keep a disconnected participant this long so it can resume.
 *
 * Five minutes rather than the 90 seconds it was until 2026-11-20. Someone who verifies with the
 * same phone for both sides — the other device's QR code first, then their own — has their browser
 * in the background for well over a minute, and the old window removed them in between. A held
 * seat costs little: before the call a guest's seat in its grace window goes to a newcomer anyway
 * (see the ghost eviction in ./rooms), and the one left waiting is told at once that the other is
 * away (`peer-away`), so they are not looking at a "connecting" that never comes.
 */
const GRACE_MS = 5 * 60_000;
/**
 * Scheduled calls hold the seat considerably longer. For an appointment, waiting is the normal
 * case — someone who opens the window at 14:00 and waits for 14:15 will have their device
 * sleep in between. After the ad-hoc window they would be removed, return via the invitation, and
 * `resetIdentity` would demand a SECOND wallet presentation.
 *
 * Harmless, because in a `p-` room every seat is bound to a role from the signed token: a
 * waiting seat blocks nobody — only the holder of that same token could occupy it anyway,
 * which is precisely the person we are holding it for.
 */
const PLANNED_GRACE_MS = 15 * 60_000;

// Apply the WRP whitelist to a client-supplied attribute list (see ./wrp-policy).
//
// An out-of-scope attribute is always AUDITED, never silently dropped, and — with
// EUDI_WRP_STRICT=on — refused outright with `policy_violation`.
//
// Otherwise (transitional default) it is narrowed to the whitelist, because older clients
// still offer birth_date/issuing_country/address and do not understand a policy_violation
// error. Narrowing keeps those sessions working
// on LESS data than they asked for. Either way the wallet request is identical — the
// egress gate in eudiplo.ts is hard in both modes.
function applyPolicy(
  attrs: any, roomId: string, p: Participant | undefined,
): { attrs: SemanticAttr[]; rejected: string[] } {
  const { allowed, rejected } = resolveAttributes(attrs); // throws in strict mode
  if (rejected.length) auditPolicyViolation(roomId, p, allowed, rejected, 'narrowed');
  return { attrs: allowed, rejected };
}

// One place that writes a policy event, so a violation can never be applied without a
// record. `attrs` is what we ended up using, `rejected` what was refused/dropped.
function auditPolicyViolation(
  roomId: string, p: Participant | undefined,
  attrs: readonly string[], rejected: readonly string[],
  status: 'narrowed' | 'rejected',
): void {
  console.warn(`[policy] ${status} attrs=[${rejected.join(',')}] room=${roomId.slice(0, 8)}`);
  recordAudit({
    event: 'policy-violation', status,
    roomId, clientId: p?.clientId, role: p?.role, attrs, rejected,
  });
}
/**
 * The widest PID config this instance may ask for: every attribute its policy allows (under
 * `own-registration` the widest set the certificate lists).
 *
 * Registered once at startup, not first at the first call — so that EUDIPLO has issued (or
 * refused) the registration certificate before anyone scans a QR code, and the status report
 * (./verifier-status) can say what that certificate covers. A config that cannot be registered
 * is then a line in the startup log instead of a sign-in failing on someone's phone.
 */
let scopeConfigId: string | null = null;
async function registerScopeConfig(): Promise<void> {
  const attrs = [...WIDEST_REQUEST] as SemanticAttr[];
  if (!requiresWalletPresentation(attrs)) return;
  const profiles = profilesFor(attrs);
  const id = configId(profiles.map((p) => p.id), attrs);
  await ensureVerifierConfig(id, buildDcql(profiles, attrs), 'pid');
  scopeConfigId = verifierConfigId(id);
}

function verifierStatusSources(): StatusSources {
  const p = policyDescriptor();
  return {
    verifierOff: VERIFIER_OFF,
    host: verifierHost(),
    tenant: verifierTenantId(),
    defaultTenant: isDefaultVerifierTenant(),
    relyingParty: RELYING_PARTY,
    attributes: { policy: p.policyId, requested: [...p.allowedAttributes], permitted: [...p.registrationPermits], narrowed: p.narrowed },
    scopeConfigId: () => scopeConfigId ?? registeredPidConfigIds()[0] ?? null,
    get: verifierGet,
  };
}

/** Register the scope config (until it worked once), then report. Never throws. */
async function verifierStatusRound(): Promise<void> {
  if (!VERIFIER_OFF && verifierHost() && !scopeConfigId) {
    try { await registerScopeConfig(); }
    catch (e: any) { console.warn(`[verifier-status] could not register the PID config: ${e?.message || e}`); }
  }
  try { await refreshVerifierStatus(verifierStatusSources()); }
  catch (e: any) { console.warn(`[verifier-status] ${e?.message || e}`); }
}

/**
 * Issue and send a fresh wallet offer.
 *
 * EUDIPLO consumes an offer on the FIRST presentation attempt, even when that attempt fails or
 * is cancelled. It then rejects every further presentation — towards the wallet, not towards
 * this service: nothing reports it. Anyone rescanning the same QR code runs into a dead end that
 * looks, from outside, like a wallet bug.
 *
 * The old offer is therefore discarded rather than reused.
 */
/**
 * "Weiter in der d-you Wallet" — the loading state of the touchpoint design guide
 * (bmi.usercontent.opencode.de/eudi-wallet/developer-guide/rp/guide/touchpoint_design).
 *
 * The webhook only tells us the END of a presentation. That a wallet has scanned the code and
 * fetched the request is visible only as the session's status at EUDIPLO (`active` → `fetched`).
 * So once the participant has opened the wallet modal, that status is polled, every two seconds,
 * for at most ten minutes, and `auth-progress` is sent once it reads `fetched`.
 *
 * It also catches a callback that never arrives: the verifier may send it only once, and a restart
 * or a network fault at that moment would leave the person waiting in front of a used code. A final
 * status that is still unanswered at the NEXT look is settled from here, on the same read-back the
 * callback uses. One look later, so that the callback normally comes first.
 *
 * Read-only and best effort: three failed lookups in a row end the watch, and the modal stays as
 * it is. It pauses while the socket is closed — a phone suspends the page while its wallet is in
 * front — and ends by itself on a new offer, on success and when the participant is gone.
 */
const walletWatches = new WeakMap<Participant, { sessionId: string; timer: ReturnType<typeof setInterval> }>();
const FINAL_STATUS: readonly unknown[] = ['completed', 'failed', 'cancelled'];
function watchWalletFetch(room: Room, participant: Participant, origin: string): void {
  const sessionId = participant.verifierSessionId;
  if (VERIFIER_OFF || !sessionId) return;
  const running = walletWatches.get(participant);
  if (running?.sessionId === sessionId) return;
  // A watch for an offer that was replaced since.
  if (running) clearInterval(running.timer);
  const until = Date.now() + 10 * 60_000;
  const current = () => !participant.verified && participant.verifierSessionId === sessionId
    && room.participants.includes(participant) && Date.now() <= until;
  let busy = false;
  let fetched = false;
  let final = false;
  let failures = 0;
  const stop = () => {
    clearInterval(timer);
    if (walletWatches.get(participant)?.timer === timer) walletWatches.delete(participant);
  };
  const timer = setInterval(async () => {
    if (busy) return;
    if (!current()) return stop();
    if (participant.ws.readyState !== participant.ws.OPEN) return;
    busy = true;
    try {
      const status = (await verifierGet(`/api/session/${encodeURIComponent(sessionId)}`))?.status;
      failures = 0;
      if (!current()) return stop();
      if (status === 'fetched' && !fetched) {
        fetched = true;
        send(participant.ws, { type: 'auth-progress', state: 'fetched' });
      } else if (FINAL_STATUS.includes(status)) {
        if (!final) { final = true; return; }
        stop();
        const payload = await confirmedPresentation({}, sessionId);
        if (!payload || !current()) return;
        console.warn(`[webhook] ${participant.role}: no callback for a finished presentation — settled by asking the verifier`);
        settlePresentation(room, participant, payload, origin);
      } else if (status && status !== 'active' && status !== 'fetched') stop();
    } catch {
      if (++failures >= 3) stop();
    } finally {
      busy = false;
    }
  }, 2000);
  walletWatches.set(participant, { sessionId, timer });
}

async function reissueAuthOffer(participant: Participant, room: Room, origin: string): Promise<void> {
  participant.offer = undefined;
  participant.pendingBinding = undefined;
  // The consumed session is of no further use to anyone — least of all to the person who
  // just failed to present. Purged here rather than in ensureAuthOffer alone, because the
  // early return below (nothing left to present) skips that path entirely.
  purgeVerifierSession(participant.verifierSessionId, 'failed');
  participant.verifierSessionId = undefined;
  const attrs = attrsFor(room, participant);
  if (!requiresWalletPresentation(attrs)) return;
  try {
    if (!(await ensureAuthOffer(participant, attrs, origin, room.id))) return;
    send(participant.ws, { type: 'auth', uri: participant.offer!.uri, crossDeviceUri: participant.offer!.crossDeviceUri });
  } catch (e: any) {
    console.error('[eudiplo] Erneuerung des Angebots fehlgeschlagen:', e?.body || e?.message || e);
    send(participant.ws, { type: 'error', message: 'EUDIPLO offer failed' });
  }
}

// Create the EUDIPLO presentation offer a participant needs to present `attrs`.
// The active credential profiles decide the DCQL query (mdoc and/or SD-JWT etc.) and the
// trust framework; multiple profiles → one offer the wallet can satisfy in any format.
/**
 * Where the wallet sends its browser after a presentation. Never the bare room link: a phone that
 * scanned the code shown on a computer would open the whosit app with it and join the caller's own
 * room as the guest (see public/app.js, backFromWallet).
 *
 * - Offer for a browser: `/zurueck?r=`. `r`, not `room`: Android opens the app for any link on the
 *   domain, and an app bundle that predates this would read `room` and join.
 * - Offer for the whosit app: `/?room=…&zurueck=1&app=1`. The app link that has always reached the
 *   app — on a real iPhone (2026-10-27) `/zurueck` kept opening the browser even after a reinstall,
 *   `/?room=` opened the app. The app sits in that very room, so it only comes to the front;
 *   `zurueck=1` keeps any browser that gets the link from joining. `app=1`: should iOS hand it to
 *   the browser after all, that page offers whosit://open/zurueck — see showWalletDone.
 */
function walletReturnUrl(origin: string, roomId: string, ws?: WebSocket): string {
  const room = encodeURIComponent(roomId);
  if (ws && appSockets.has(ws)) return `${origin}/?room=${room}&zurueck=1&app=1`;
  return `${origin}/zurueck?r=${room}`;
}

/** Returns false when the offer is no longer wanted once it exists (the participant left, or a
 *  newer offer was asked for, while it was being created) — it is then already purged at the
 *  verifier and nothing is to be sent. */
async function ensureAuthOffer(participant: Participant, attrs: SemanticAttr[], origin: string, roomId?: string): Promise<boolean> {
  // Taken before the first await. A join and a set-config right after it ask for two offers at
  // once (found by the ERICA run, 2026-11-05); whichever came back last used to win, even when it
  // was the join's offer for the attributes the host had just changed.
  const seq = (participant.offerSeq ?? 0) + 1;
  participant.offerSeq = seq;
  // Last line of defence before a wallet request is built. `attrs` normally arrived via
  // applyPolicy() and is already in scope — but a Pro RoomStore may hand back a room
  // PERSISTED before the WRP scoping. Refusing would strand that room, so degrade to the
  // allowed subset and audit; the offer is then narrower than the stored config, never wider.
  const { allowed, rejected } = partitionAttributes(attrs);
  if (rejected.length) auditPolicyViolation(roomId ?? '', participant, allowed, rejected, 'narrowed');
  attrs = allowed;
  const profiles = profilesFor(attrs);
  const dcql = buildDcql(profiles, attrs);
  const requestId = configId(profiles.map((p) => p.id), attrs);
  // kind:'pid' → the WRP whitelist is enforced against the outgoing query (see eudiplo.ts).
  await ensureVerifierConfig(requestId, dcql, 'pid');
  // Saving a config can take longer than the whole of a newer offer whose config is known. Going on
  // would purge that newer session below, and the code on the screen would lead nowhere.
  if (participant.left || participant.offerSeq !== seq) return false;
  console.log(`[eudiplo] offer ${participant.role} attrs=[${attrs.join(',')}] profiles=[${profiles.map((p) => p.id).join(',')}]`);
  const webhookUrl = `${origin}/webhook/${participant.sessionId}?t=${participant.webhookToken}`;
  const redirectUri = roomId ? walletReturnUrl(origin, roomId, participant.ws) : undefined;
  // Channel binding: only when the client reported a fingerprint AND the active profiles
  // support the check. Both must hold — see ./channel-binding.
  const txData = bindingFor(participant, profiles, roomId);
  participant.channelBound = undefined;          // only becomes true through verification
  // Whatever session this participant held before is now unreachable — overwriting the id
  // without deleting it would strand the claims at the verifier until its TTL sweep.
  purgeVerifierSession(participant.verifierSessionId, 'reissued');
  participant.verifierSessionId = undefined;
  const offer = await createVerifierOffer(webhookUrl, requestId, redirectUri, txData);
  // The await above is a window (audit #9, 2026-11-05): the participant may have left, or a
  // second offer may have been made for them meanwhile. A session stored on someone gone is never
  // purged; one overwritten here would be stranded — either way its claims would stay at the
  // verifier until its TTL.
  if (participant.left) {
    purgeVerifierSession(offer.sessionId, 'left');
    return false;
  }
  if (participant.offerSeq !== seq) {
    purgeVerifierSession(offer.sessionId, 'reissued');
    return false;
  }
  purgeVerifierSession(participant.verifierSessionId, 'reissued');
  participant.offer = offer;
  participant.verifierSessionId = offer.sessionId;
  participant.pendingBinding = txData.length > 0;
  return true;
}

/** A single, unmistakable warning: the client wants binding, the configuration cannot deliver
 *  it. No abort — an operator's configuration mistake should not take down the whole service —
 *  but it must never go unnoticed either, and the binding is then claimed nowhere
 *  (channelBound stays false). */
let warnedUnboundable = false;

function bindingFor(participant: Participant, profiles: CredentialProfile[], roomId?: string): TransactionDataEntry[] {
  if (!participant.dtlsFingerprint || !roomId) return [];
  // Being switched off is the normal case (see bindingEnabled) — no warning for that, or
  // every startup would carry a warning that means nothing.
  if (!bindingEnabled()) return [];
  if (!bindingSupported(profiles)) {
    if (!warnedUnboundable) {
      warnedUnboundable = true;
      console.warn(
        '[channel-binding] the client asks for channel binding, but the active profiles ' +
        `[${profiles.map((p) => p.id).join(',')}] cannot provide it — EUDIPLO evaluates ` +
        'transaction_data for dc+sd-jwt only. The connection continues WITHOUT binding and is ' +
        'not reported as bound anywhere. Remedy: ' +
        'EUDI_CREDENTIAL_PROFILES=pid_sdjwt (see src/channel-binding.ts).',
      );
    }
    return [];
  }
  return [buildTransactionData({
    credentialIds: profiles.map((p) => p.id),
    fingerprint: participant.dtlsFingerprint,
    roomId,
  })];
}

// How long an in-call credential request may sit open (consent + wallet round-trip).
const CREDENTIAL_REQUEST_TTL_MS = Math.max(60, Number(process.env.EUDI_CREDENTIAL_REQUEST_TTL || 300)) * 1000;

// EUDIPLO offer for an in-call credential request — same transport as the PID gate,
// but the DCQL comes from the catalog entry and the session is the REQUEST's own.
/** Returns false when the request ended while the offer was being created (cancelled, expired,
 *  a party left) — the new session is then purged at once and nothing is to be sent. */
async function ensureCredentialOffer(r: CredentialRequest, origin: string, roomId?: string): Promise<boolean> {
  const c = r.credential;
  const requestId = catalogConfigId(c);
  // kind:'catalog' → a non-PID credential type with its own consent step; the PID
  // attribute whitelist does not apply (see VerifierConfigKind in eudiplo.ts).
  await ensureVerifierConfig(requestId, buildCatalogDcql(c), 'catalog');
  console.log(`[eudiplo] in-call offer ${c.id} for ${r.target.role} (${r.target.clientId.slice(0, 8)})`);
  const webhookUrl = `${origin}/webhook/${r.sessionId}?t=${r.webhookToken}`;
  const redirectUri = roomId ? walletReturnUrl(origin, roomId, r.target.ws) : undefined;
  const offer = await createVerifierOffer(webhookUrl, requestId, redirectUri);
  if (r.status !== 'accepted') {
    purgeVerifierSession(offer.sessionId, 'credential-request');
    return false;
  }
  r.offer = offer;
  r.verifierSessionId = offer.sessionId;
  return true;
}

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

// Pluggable pieces (room store, verification sink, signaling plugins) and the loaded modules.
// Starts as the Community defaults and is replaced once loadExtensions() resolves — before
// listen(), so no request is ever served with a half-initialized set. See ./module-loader.
let ext: Extensions = { roomStore: communityRoomStore, verificationSink: noopVerificationSink, plugins: [], enabledFeatures: [], modules: [] };

// Which edition this instance declares itself as. It no longer decides the module capabilities —
// those are on exactly when their module is loaded (see enabledFeatures()). What still reads it:
// the credential profiles (./credential-profiles) and the label in /capabilities. The
// launch promo (EUDI_PROMO_ALL_PRO) forces the EFFECTIVE edition to `pro` for everyone —
// see ./core/edition. CONFIGURED_EDITION keeps the real, licensed edition for transparency.
const CONFIGURED_EDITION = configuredEdition();
// EUDI_VERIFIER=none: evaluation without a verifier — every call anonymous (./core/verifier-mode).
const VERIFIER_OFF = verifierMode() === 'none';
const PROMO_ALL_PRO = promoAllPro();
const EDITION: 'community' | 'pro' = effectiveEdition();
// Capabilities switched off by the operator. Resolved ONCE at startup, right after the modules
// have loaded (their capability ids are only known then), so the startup message cannot diverge
// from what the instance actually does.
let FEATURES_OFF = parseFeaturesOff();

// onReady must fire at most once per room (maybeConnect may run several times).
const readyFired = new WeakSet<Room>();

// Fire a lifecycle hook on every plugin, best-effort: a throwing/rejecting hook is
// logged and swallowed so a plugin can never break signaling.
function firePlugins(fn: (p: SignalingPlugin) => void | Promise<void>): void {
  for (const p of ext.plugins) {
    try { Promise.resolve(fn(p)).catch((e) => console.warn(`[modules] plugin ${p.name} hook failed:`, e?.message || e)); }
    catch (e: any) { console.warn(`[modules] plugin ${p.name} hook failed:`, e?.message || e); }
  }
}
// Record a verification event. Goes to the always-on, PII-free audit log (./audit) which
// then forwards to the Pro verificationSink (retainable trail) when one is loaded — so
// the compliance record exists in every edition and Pro adds retention, not the record.
function recordVerification(ev: VerificationEvent): void {
  recordAudit({
    event: ev.type,
    status: ev.type === 'verified' || ev.type === 'credential-presented' ? 'success'
      : ev.type === 'credential-requested' ? 'pending' : 'failure',
    roomId: ev.roomId,
    clientId: ev.clientId,
    role: ev.role,
    attrs: ev.attrs,
    claimKeys: ev.claimKeys,
    credentialId: ev.credentialId,
    requestedByClientId: ev.requestedBy,
    credentialFormat: ev.credentialFormat,
    profileId: ev.profileId,
  });
}

const app = express();
// SDP/ICE travel over WebSocket, not HTTP — no HTTP route needs a large body, so
// keep the JSON limit tight (webhook payloads are small) to bound memory/DoS.
// EUDI_PROXY_SECRET: only what came through the operator's proxy (./proxy-secret). Before everything.
app.use((req, res, next) => {
  if (fromProxy(req)) { next(); return; }
  res.status(403).type('text/plain').send('forbidden');
});
app.use(express.json({ limit: '256kb' }));

// Framing policy when the `embed` feature is active:
//   - EMBED_ALLOWED_ANCESTORS set → embedding allowed for exactly those origins.
//   - EMBED_SIGNING_SECRET set → framing DENIED by default; only /?embed=1&tok=<valid> opens
//     it, for the origins named in the signed token (hardened mode).
//   - NEITHER set → framing denied, as without the feature.
// Otherwise: deny framing entirely (clickjacking protection). See scripts/embed-token.mjs.
//
// NO WILDCARD DEFAULT: enabling `embed` without configured origins must not let ANY
// third-party page frame the app — an attack surface created by omission rather than by
// decision. Opening framing is always a deliberate act; `assertProductionConfig`
// rejects a configured `*` in production.
const EMBED_ANCESTORS = (process.env.EMBED_ALLOWED_ANCESTORS || '').trim();
const EMBED_SECRET = (process.env.EMBED_SIGNING_SECRET || '').trim();

function b64urlToBuf(s: string): Buffer { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
interface EmbedPayload { m?: string; r?: string[]; d?: string[]; l?: boolean; o?: string[]; e?: number }
// Verify an embed token: "<payload-b64url>.<hmac-b64url>", HMAC-SHA256 over the payload.
function verifyEmbedToken(tok: string): EmbedPayload | null {
  if (!EMBED_SECRET) return null;
  const parts = tok.split('.');
  if (parts.length !== 2) return null;
  const expected = createHmac('sha256', EMBED_SECRET).update(parts[0]).digest();
  let sig: Buffer;
  try { sig = b64urlToBuf(parts[1]); } catch { return null; }
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  let payload: EmbedPayload;
  try { payload = JSON.parse(b64urlToBuf(parts[0]).toString('utf8')); } catch { return null; }
  if (payload.e && Date.now() / 1000 > payload.e) return null; // expired
  return payload;
}

app.use((_req, res, next) => {
  // Baseline headers on every answer (2026-11-05). HSTS: a browser that was here once never
  // speaks plain HTTP to this host again (ignored on http://localhost). nosniff: a file is what
  // its Content-Type says. Referrer: room links carry the room id — other sites get the origin
  // at most. Permissions: features this app never uses are off, so an injected script could not
  // use them either; camera and microphone are untouched.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=()');
  if (enabledFeatures().has('embed') && !EMBED_SECRET && EMBED_ANCESTORS) {
    res.setHeader('Content-Security-Policy', `frame-ancestors ${EMBED_ANCESTORS}`);
  } else {
    // Community, or hardened embed (token gate handled per-request in the "/" route).
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  }
  next();
});

// Root shows the LANDING page; the call app only when explicitly entered:
//   /?room=…  invitation links (unchanged, keep working)
//   /?new=1   "Anruf starten" CTA → app generates a fresh room
//   /?solo=1  internal single-device test path
//   /?embed=1 embedded widget (iframe on a third-party page, Pro)
// iOS Universal Links: with EUDI_IOS_APP_ID set (e.g. "TEAMID.com.example.app"), the
// apple-app-site-association file tells iOS that ?room= links on this domain open the
// native app when installed (Safari otherwise). Served without extension and as JSON
// per Apple's spec. Unset (default): 404 — self-hosters opt in with their own app ID.
const IOS_APP_ID = (process.env.EUDI_IOS_APP_ID || '').trim();
app.get('/.well-known/apple-app-site-association', (_req, res) => {
  if (!IOS_APP_ID) { res.status(404).end(); return; }
  res.type('application/json').json({
    applinks: {
      details: [{
        appIDs: [IOS_APP_ID],
        components: [
          // Only room links open the app — the marketing pages stay in the browser.
          { '/': '/', '?': { room: '?*' } },
          { '/': '/index.html', '?': { room: '?*' } },
          // Pairing a phone to sign for a browser participant (qes-device, ./device-pairing).
          // Unlike `inv` below this is safe to route to the app before every installed build
          // understands it: an older build would open a fresh room, but a pairing QR code is
          // only ever scanned right after it is shown — the user notices at once, and a browser
          // could not do anything with the link either (the key has to be in the app).
          { '/': '/', '?': { pair: '?*' } },
          { '/': '/index.html', '?': { pair: '?*' } },
          // The wallet's way back (walletReturnUrl). With the call in the app and the wallet on
          // the same phone, this brings the app back to the front instead of leaving the person
          // on a browser page. The app never joins on it: it carries `r`, not `room` — a build
          // that predates it just comes to the front, a newer one stays in its call or says
          // "done, continue on the other device" (public/app.js, openRoomUrl).
          { '/': '/zurueck', '?': { r: '?*' } },
          // DELIBERATELY NOT YET: `?inv=` (scheduled call). The shipped app only understands
          // the parameter from the next build onwards — an older app would capture the
          // appointment link, ignore the parameter and open a FRESH ad-hoc room. Without this
          // entry the link opens the browser, where it works. Once a build with inv support is
          // rolled out, add here:
          //   { '/': '/', '?': { inv: '?*' } },
          //   { '/': '/index.html', '?': { inv: '?*' } },
        ],
      }],
    },
  });
});

// Android App Links: with EUDI_ANDROID_PACKAGE + EUDI_ANDROID_SHA256 set, the Digital
// Asset Links file lets whosit.eu links open the installed Android app (verified links).
// SHA256 = comma-separated cert fingerprint(s) from Play App Signing. Unset: 404.
const ANDROID_PACKAGE = (process.env.EUDI_ANDROID_PACKAGE || '').trim();
const ANDROID_SHA256 = (process.env.EUDI_ANDROID_SHA256 || '').split(',').map((s) => s.trim()).filter(Boolean);
app.get('/.well-known/assetlinks.json', (_req, res) => {
  if (!ANDROID_PACKAGE || ANDROID_SHA256.length === 0) { res.status(404).end(); return; }
  res.type('application/json').json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: ANDROID_SHA256 },
  }]);
});

// Scheduled call (`planned-invites`, see ./invite-token). Mints two invitations for ONE fresh
// room: one for the host, one to share. Both carry the same arrangement, so that at
// appointment time arrival order does not decide who hosts and what is requested. No server
// state — no room is created here yet.
const INVITE_LEAD_S = 15 * 60;         // this far before the appointment the link opens
const INVITE_TRAIL_S = 2 * 60 * 60;    // this long after the end it remains valid
const INVITE_MAX_AHEAD_S = 400 * 24 * 60 * 60;
const INVITE_MAX_DURATION_S = 12 * 60 * 60;

// The mint endpoint is also called from the app (capacitor://localhost), i.e. a foreign
// origin: a JSON POST triggers a preflight that has to be answered.
const inviteCors: express.RequestHandler = (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  next();
};
app.options('/invite', inviteCors);
// Optional per-IP brake on the unauthenticated mint/sign endpoints (see ./rate-limit).
// Off unless configured; 0 = off.
// On by default since 2026-11-05 (were 0 = off): both endpoints answer anyone, and /wallet-pass
// signs with the operator's pass certificate. 0 still switches a limit off.
const RATE_LIMIT_INVITE = rateLimitFromEnv('EUDI_RATE_LIMIT_INVITE', 100);
const RATE_LIMIT_WALLET_PASS = rateLimitFromEnv('EUDI_RATE_LIMIT_WALLET_PASS', 30);
app.post('/invite', inviteCors, rateLimit(RATE_LIMIT_INVITE), (req, res) => {
  if (!enabledFeatures().has('planned-invites')) {
    res.status(501).json({ error: 'planned invites not configured' }); return;
  }
  // Staff token (tenant instance, see ./staff-token). Without EUDI_STAFF_SECRET the layer is
  // off and /invite stays open, so existing deployments where any visitor may create an
  // appointment keep working.
  if (staffGateActive()) {
    const tok = (req.headers['x-staff-token'] as string | undefined) ?? (req.body || {}).staff;
    const v = verifyStaffToken(tok);
    if (!v.ok) {
      // The outward reason is deliberately coarse: someone without a token should not learn
      // whether one is expired or wrongly signed. The log keeps the precise reason.
      console.log(`[staff] Terminausstellung abgelehnt — grund=${v.reason}`);
      res.status(401).json({ error: 'staff token required' });
      return;
    }
    console.log(`[staff] Termin ausgestellt von "${v.payload.label}"`);
  }
  const r = issuePlannedInvite((req.body || {}) as Record<string, unknown>);
  if (!r.ok) { res.status(r.status).json(r.body); return; }
  res.json(r.invite);
});

type PlannedInvite = {
  room: string; hostToken: string; guestToken: string; nbf: number; exp: number;
  requestedAttrs: SemanticAttr[]; disclosedAttrs: SemanticAttr[]; mode: Mode; openRoom: boolean;
};
/**
 * Mint the two invitations of one scheduled call — for POST /invite and for a module's
 * `invites` port alike, so both apply the same window, duration and WRP rules. `via` only
 * names the caller in the log.
 */
function issuePlannedInvite(body: Record<string, unknown>, via?: string):
  { ok: true; invite: PlannedInvite } | { ok: false; status: number; body: { error: string; message?: string; rejected?: string[] } } {
  const mode: Mode = isMode(body.mode) ? body.mode : 'video';
  const start = Date.parse(String(body.start ?? ''));
  const end = Date.parse(String(body.end ?? ''));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, status: 400, body: { error: 'invalid start/end' } };
  }
  const now = Date.now();
  // Only an hour of leeway backwards (time zone and clock errors), a good year forwards: a
  // token valid for years is standing access, not an appointment.
  if (start < now - 60 * 60 * 1000 || start > now + INVITE_MAX_AHEAD_S * 1000) {
    return { ok: false, status: 400, body: { error: 'start out of range' } };
  }
  if (end - start > INVITE_MAX_DURATION_S * 1000) {
    return { ok: false, status: 400, body: { error: 'duration too long' } };
  }
  const room = newPlannedRoomId();
  // The same WRP check as in set-config: what does not pass here must not survive inside a
  // token either. It is checked again on join (see handleJoin) — the policy may have tightened
  // between issuing and the appointment.
  let requestedAttrs: SemanticAttr[];
  let disclosedAttrs: SemanticAttr[];
  try {
    requestedAttrs = applyPolicy(body.requestedAttrs, room, undefined).attrs;
    disclosedAttrs = applyPolicy(body.disclosedAttrs, room, undefined).attrs;
  } catch (e) {
    if (e instanceof PolicyViolationError) {
      auditPolicyViolation(room, undefined, [], e.rejected, 'rejected');
      return { ok: false, status: 400, body: { error: e.code, message: e.message, rejected: e.rejected } };
    }
    throw e;
  }
  const nbf = Math.floor(start / 1000) - INVITE_LEAD_S;
  const exp = Math.floor(end / 1000) + INVITE_TRAIL_S;
  // Group call: the same rule as set-config's openRoom — only where multi-party is on.
  const openRoom = body.openRoom === true && isMultiParty();
  const { hostToken, guestToken } = mintInvitePair({
    room, m: mode, r: requestedAttrs, d: disclosedAttrs, nbf, exp, ...(openRoom ? { g: true as const } : {}),
  });
  console.log(`[invite] geplant${via ? ` via=${via}` : ''} room=${auditHash('room', room)} mode=${mode} gruppe=${openRoom} request=[${requestedAttrs.join(',')}] disclose=[${disclosedAttrs.join(',')}] gueltig=${new Date(nbf * 1000).toISOString()}…${new Date(exp * 1000).toISOString()}`);
  return { ok: true, invite: { room, hostToken, guestToken, nbf, exp, requestedAttrs, disclosedAttrs, mode, openRoom } };
}

// Apple Wallet appointment pass: a scheduled verified call as .pkpass (Community `wallet-pass`,
// config-gated — see src/wallet-pass.ts). Stateless: everything the pass
// needs travels in the query; the QR/back-link is the room URL on THIS origin.
app.get('/wallet-pass', rateLimit(RATE_LIMIT_WALLET_PASS), (req, res) => {
  if (!enabledFeatures().has('wallet-pass')) { res.status(404).end(); return; }
  // Scheduled call: the pass carries the HOST invitation, not the room id — otherwise it
  // would lead into a room its holder cannot enter without a token.
  const inv = String(req.query.inv || '');
  if (inv) {
    const v = verifyInvite(inv);
    if (!v.ok) { res.status(400).json({ error: `invalid invite (${v.reason})` }); return; }
    const title = String(req.query.title || 'whosit – EUDI Verified Contact').slice(0, 120);
    const lang = ['de', 'en', 'fr'].includes(String(req.query.lang)) ? String(req.query.lang) : 'de';
    const start = new Date(String(req.query.start || ''));
    const end = new Date(String(req.query.end || ''));
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
      res.status(400).json({ error: 'invalid start/end' }); return;
    }
    try {
      const roomUrl = `${publicOriginFrom(req)}/?inv=${encodeURIComponent(inv)}`;
      const pkpass = buildTerminPass({ roomUrl, roomId: v.payload.room, title, start, end, locale: lang });
      res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
      res.setHeader('Content-Disposition', 'attachment; filename="termin.pkpass"');
      res.send(pkpass);
    } catch (e) {
      console.error('[wallet-pass] build failed:', (e as Error).message);
      res.status(500).json({ error: 'pass generation failed' });
    }
    return;
  }
  const room = String(req.query.room || '');
  // A fixed title: this pass carries the operator's signature, and nothing vouches for the text here.
  const title = 'whosit – EUDI Verified Contact';
  const lang = ['de', 'en', 'fr'].includes(String(req.query.lang)) ? String(req.query.lang) : 'de';
  const start = new Date(String(req.query.start || ''));
  const end = new Date(String(req.query.end || ''));
  if (!/^[A-Za-z0-9-]{8,64}$/.test(room) || isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
    res.status(400).json({ error: 'invalid room/start/end' }); return;
  }
  // Without an invitation, only for a room that is open right now — the host is in it when they
  // press the button. Otherwise anyone could have passes signed with the operator's certificate,
  // with a title of their choosing, in bulk (audit #11, 2026-11-05).
  if (!ext.roomStore.has?.(room)) { res.status(400).json({ error: 'unknown room' }); return; }
  // On an instance with a host list the room needs a host who met it: opening one takes no sign-in.
  if (hostGateActive() && !ext.roomStore.hasAdmittedHost?.(room)) { res.status(403).json({ error: 'host not signed in' }); return; }
  try {
    const roomUrl = `${publicOriginFrom(req)}/?room=${encodeURIComponent(room)}`;
    const pkpass = buildTerminPass({ roomUrl, roomId: room, title, start, end, locale: lang });
    res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
    res.setHeader('Content-Disposition', 'attachment; filename="termin.pkpass"');
    res.send(pkpass);
  } catch (e) {
    console.error('[wallet-pass] build failed:', (e as Error).message);
    res.status(500).json({ error: 'pass generation failed' });
  }
});

/** The app page, with its Content-Security-Policy (./csp). Every route that shows the app goes
 *  through here; the policy is an ADDITIONAL header next to the frame-ancestors one, and browsers
 *  enforce both. */
const INDEX_FILE = path.join(__dirname, '..', 'public', 'index.html');
let indexPolicyHtml: string | null = null;
function serveApp(req: express.Request, res: express.Response): void {
  if (BRANDING) return sendBranded(res, 'index.html');
  indexPolicyHtml ??= fs.readFileSync(INDEX_FILE, 'utf8');
  res.append('Content-Security-Policy', appPagePolicy(indexPolicyHtml, req.headers.host));
  res.set('Cache-Control', 'no-cache').sendFile(INDEX_FILE);
}
app.get('/index.html', serveApp);

// The wallet's way back (walletReturnUrl): the app itself, which decides on the client whether this
// browser rejoins the room or just says "done". Never an operator's start page.
app.get('/zurueck', serveApp);

// Must be registered BEFORE express.static: the query fork below decides what "/" means, and
// the static handler would answer with index.html before it ever runs.
app.get('/', (req, res, next) => {
  const isEmbed = 'embed' in req.query;
  // Hardened embedding: a valid signed token gates BOTH the allowed ancestor origins and
  // the requestable attributes. Without EMBED_SIGNING_SECRET this block is inert (open mode).
  if (isEmbed && EMBED_SECRET && enabledFeatures().has('embed')) {
    const payload = verifyEmbedToken(String(req.query.tok || ''));
    if (!payload) {
      res.status(403).setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      res.type('html').send('<!doctype html><meta charset=utf-8><body style="font:16px system-ui;padding:2rem;color:#1b2433">Ungültiges oder abgelaufenes Embed-Token.</body>');
      return;
    }
    const origins = payload.o && payload.o.length ? payload.o.join(' ') : "'self'";
    res.setHeader('Content-Security-Policy', `frame-ancestors ${origins}`);
    return serveApp(req, res);
  }
  // `inv` marks a scheduled call: the room id sits inside the signed invitation, not in the
  // URL — so this parameter must open the app, not an operator's start page. `pair` is the
  // phone-signature QR code (./device-pairing): without it, a phone whose link is not taken
  // by the app would land on the operator's start page and never see the pairing page.
  if ('room' in req.query || 'inv' in req.query || 'pair' in req.query || 'new' in req.query || 'solo' in req.query || isEmbed) {
    return serveApp(req, res);
  }
  // Where the operator supplies a start page, it owns "/" — see ./operator-pages. Without one
  // the bare URL opens the tool itself: this is a calling application, not a website, and an
  // instance someone else runs should not greet visitors with the project's marketing.
  const home = OPERATOR ? resolveOperatorHome(OPERATOR) : null;
  if (home) { res.set('Cache-Control', 'no-cache').sendFile(home); return; }
  return serveApp(req, res);
});

/**
 * Serve HTML carrying this instance's branding (see ./branding).
 *
 * Must run BEFORE express.static, otherwise the static handler ships the file unchanged.
 * Without branding configuration this is a pure pass-through — the file is served unchanged.
 */
function sendBranded(res: express.Response, file: string): void {
  const full = path.join(__dirname, '..', 'public', file);
  if (!BRANDING) { res.sendFile(full); return; }
  fs.readFile(full, 'utf8', (err, html) => {
    if (err) { res.status(404).end(); return; }
    const out = brandHtml(html, BRANDING);
    if (file === 'index.html') res.append('Content-Security-Policy', appPagePolicy(out, res.req.headers.host));
    res.type('html').set('Cache-Control', 'no-cache').send(out);
  });
}
// MUST be registered BEFORE the branding interceptor below. Express takes the first matching
// route, and that one matches every *.html — with branding switched on it would serve the
// placeholder from public/ and make the operator's real imprint unreachable under
// /impressum.html, while /impressum still worked. The interceptor only exists when branding
// is configured, so a wrong order only shows once EUDI_BRAND_LOGO is set.
// Operator pages (imprint, privacy notice, press) take precedence over the neutral placeholders
// in public/. Registered before express.static, which would otherwise ship the placeholder.
// Without EUDI_OPERATOR_PAGES nothing is registered here and the behaviour is unchanged.
if (OPERATOR) {
  app.get(/^\/(impressum|datenschutz|presse)(\.html)?$/, (req, res, next) => {
    const file = resolveOperatorPage(OPERATOR, req.path);
    if (file) { res.set('Cache-Control', 'no-cache').sendFile(file); return; }
    // No page, but the details (impressum.json): the placeholder fills itself in. Branded here,
    // because the branding interceptor further down never sees a response sent from this route.
    if (req.path.startsWith('/impressum')) {
      const i = readImprint(OPERATOR);
      if (i && 'imprint' in i) {
        const html = renderImprint(fs.readFileSync(path.join(__dirname, '..', 'public', 'impressum.html'), 'utf8'), i.imprint);
        res.type('html').set('Cache-Control', 'no-cache').send(BRANDING ? brandHtml(html, BRANDING) : html);
        return;
      }
    }
    // The details (datenschutz.json): the notice is built from them and from this instance's
    // configuration as it is NOW (./privacy-notice) — it changes when the configuration does.
    if (req.path.startsWith('/datenschutz')) {
      const html = generatedPrivacyNotice();
      if (html) {
        res.type('html').set('Cache-Control', 'no-cache').send(BRANDING ? brandHtml(html, BRANDING) : html);
        return;
      }
    }
    next();                                         // not provided → placeholder from public/
  });
  // Redirects AWAY from /operator/… have to be answered before the static mount below, which
  // would otherwise serve the old file and the redirect could never fire. Only for /operator/
  // sources: that prefix belongs to the operator, so nothing of the application can be shadowed.
  // Every other redirect is answered by the fallback after the application's routes.
  app.get(/^\/operator\//, (req, res, next) => {
    const to = resolveOperatorRedirect(OPERATOR, req.path);
    if (to) { res.redirect(301, to); return; }
    next();
  });
  // Everything else in the directory: images, the logo package, downloads. Read-only, and only
  // below /operator/ so it can never collide with a route of the application.
  const operatorFiles = express.static(OPERATOR.dir, {
    index: false,
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  });
  app.use('/operator', (req, res, next) => {
    if (isOperatorFile(OPERATOR, req.path)) operatorFiles(req, res, next); else next();
  });
}

if (BRANDING) {
  app.get(/\.html$/, (req, res, next) => {
    // Only real files inside the public directory, no path tricks.
    const rel = path.normalize(req.path).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
    const full = path.join(__dirname, '..', 'public', rel);
    if (!full.startsWith(path.join(__dirname, '..', 'public'))) return next();
    fs.access(full, fs.constants.R_OK, (e) => (e ? next() : sendBranded(res, rel)));
  });
}
// no-cache so browsers always pick up the latest frontend (avoids stale app.js).
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

// Browser files shipped by modules (their clientAssetsDir), e.g. the device signature provider,
// under /modules/<id>/ and under the aliases a module declares (`/pro-client/` for paths that
// shipped app builds have baked in). Served from the module's directory, never from public/:
// that is what keeps them out of the AGPL client. Resolved per request because the modules load
// after the routes are registered. CORS open, because the native app imports them from its local
// bundle origin — a module script is subject to CORS, a classic one would not be.
const moduleStatic = new Map<string, express.RequestHandler>();
function serveModuleFiles(dir: string): express.RequestHandler {
  let h = moduleStatic.get(dir);
  if (!h) {
    h = express.static(dir, { setHeaders: (r) => r.setHeader('Cache-Control', 'no-cache') });
    moduleStatic.set(dir, h);
  }
  return h;
}
app.use((req, res, next) => {
  const [, first, second] = req.path.split('/');
  const mod = first === 'modules'
    ? ext.modules?.find((m) => m.id === second)
    : ext.modules?.find((m) => m.clientAliases.includes(first));
  if (!mod?.clientAssetsDir) return next();
  const prefix = first === 'modules' ? `/modules/${second}` : `/${first}`;
  res.setHeader('Access-Control-Allow-Origin', '*');
  // express.static resolves against req.url — hand it the part below the module's prefix, and
  // restore it if nothing was found so later routes see the original request.
  const original = req.url;
  req.url = req.url.slice(prefix.length) || '/';
  serveModuleFiles(mod.clientAssetsDir)(req, res, (err?: any) => { req.url = original; next(err); });
});

// HTTP routes modules add (ports `ModuleRoutes`) — a form page, its API. Same prefixes as their
// browser files, after them, and only while one of the module's features is on: switching a
// module off with EUDI_FEATURES_OFF must take its pages down, not just hide a button. Each router
// is built once, on first use, because the modules load after this file registered its routes.
const moduleRouters = new Map<string, express.Router>();
function moduleContext(id: string): ModuleContext {
  const base = process.env.EUDI_DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(process.cwd(), 'data'));
  const dataDir = path.join(base, 'modules', id);
  try { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); }
  catch (e: any) { console.warn(`[modules] ${id}: data directory ${dataDir} not writable: ${e?.message || e}`); }
  return {
    presentations: presentationPort(id, { record: recordVerification }),
    staff: {
      active: staffGateActive,
      verify: (t) => { const v = verifyStaffToken(t); return v.ok ? { ok: true, label: v.payload.label } : { ok: false }; },
    },
    publicOrigin: publicOriginFrom,
    dataDir,
    brandName: BRANDING?.name ?? null,
    calls: {
      redeem: (token) => redeemRun(token, id, (r) => r.room.participants.includes(r.guest)),
      done: (token, info) => {
        const r = finishRun(token, id);
        if (!r) return false;
        const summary = String(info?.summary ?? '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120);
        console.log(`[aktion] ${r.module}/${r.action} done room=${auditHash('room', r.room.id)}`);
        send(r.host.ws, { type: 'action-done', runId: r.id, from: r.guest.peerId, title: r.title, summary });
        send(r.guest.ws, { type: 'action-done', runId: r.id, title: r.title });
        return true;
      },
      status: (token) => statusOf(token, id, (r) => [r.host, r.guest].every((p) => r.room.participants.includes(p)), sendStatuses),
    },
    frameOrigins: [...APP_ORIGINS],
    // Only for the module whose page is shown after the call, and only while it is on: a ticket
    // is that page's to spend, not every module's.
    afterCall: {
      check: (t) => (afterCallModule()?.id === id ? checkTicket(t) : null),
      redeem: (t) => (afterCallModule()?.id === id ? redeemTicket(t) : null),
    },
    hosts: {
      active: hostGateActive,
      whoIs: (t) => { const e = hostSessionEntry(t); return e ? { familyName: e.family, givenName: e.given, via: e.via, signedInAt: e.signedInAt } : null; },
      admit: (familyName, givenName, via) => {
        // Only a module that offers a sign-in, and only while its feature is on: any other module
        // has no business making hosts, whatever it is asked to do.
        const mod = (ext.modules ?? []).find((m) => m.id === id);
        const on = enabledFeatures();
        if (!mod?.hostSignIn || !mod.features.some((f) => on.has(f.id))) {
          console.warn(`[host-gate] module ${id} tried to admit a host without offering a sign-in — refused`);
          return null;
        }
        if (!hostGateActive() || !mayHost(familyName, givenName)) return null;
        const how = String(via).replace(/[^\w -]/g, '').slice(0, 30);
        console.log(`[host-gate] host signed in via ${how} (module ${id})`);
        // Not in a room yet: the audit entry stands for "the host sign-in", per module.
        recordAudit({ event: 'host-admitted', status: 'success', roomId: `host-sign-in:${id}`, role: 'caller', attrs: [] });
        return mintHostSession(familyName, givenName, Date.now(), `module:${id}`);
      },
    },
    clientKey: (req) => limitKey(clientIp(req as express.Request)),
    invites: {
      available: () => enabledFeatures().has('planned-invites'),
      issue: (q) => {
        const refuse = (code: string, rejected?: string[]): never => {
          throw Object.assign(new Error(`invite refused: ${code}`), { code, rejected });
        };
        if (!enabledFeatures().has('planned-invites')) refuse('unavailable');
        const r = issuePlannedInvite({
          start: q.start, end: q.end, mode: q.mode,
          requestedAttrs: q.requestedAttrs, disclosedAttrs: q.disclosedAttrs,
        }, `module:${id}`);
        if (!r.ok) return refuse(r.body.error, r.body.rejected);
        const base = String(q.origin || PUBLIC_URL).replace(/\/+$/, '');
        const link = (tok: string) => `${base}/?inv=${encodeURIComponent(tok)}`;
        const i = r.invite;
        return {
          room: i.room, hostUrl: link(i.hostToken), guestUrl: link(i.guestToken),
          opensAt: new Date(i.nbf * 1000).toISOString(), expiresAt: new Date(i.exp * 1000).toISOString(),
          mode: i.mode, requestedAttrs: i.requestedAttrs, disclosedAttrs: i.disclosedAttrs,
        };
      },
      revoke: (room) => {
        const refuse = (code: string): never => { throw Object.assign(new Error(`revoke refused: ${code}`), { code }); };
        if (typeof room !== 'string' || !isPlannedRoomId(room) || !/^[A-Za-z0-9_-]{8,64}$/.test(room)) refuse('not-planned');
        try { revokeRoom(room); }
        catch (e: any) { console.error(`[invite] Widerruf nicht gespeichert: ${e?.message || e}`); refuse('unavailable'); }
        console.log(`[invite] zurückgezogen via=module:${id} room=${auditHash('room', room)}`);
      },
    },
  };
}
/** The actions of loaded modules whose feature is on — what a host's "Aktionen" menu offers. */
function callActions(): Array<{ mod: NonNullable<Extensions['modules']>[number]; action: NonNullable<NonNullable<Extensions['modules']>[number]['actions']>[number] }> {
  const on = enabledFeatures();
  return (ext.modules ?? []).filter((m) => m.actions?.length && m.features.some((f) => on.has(f.id)))
    .flatMap((m) => m.actions!.map((action) => ({ mod: m, action })));
}
/** The page a module shows after a call (ports `AfterCallPage`) — while its feature is on. */
function afterCallModule(): NonNullable<Extensions['modules']>[number] | undefined {
  const on = enabledFeatures();
  return (ext.modules ?? []).find((m) => m.afterCall && m.features.some((f) => on.has(f.id)));
}
/** The module that adds to the start of a call (ports `StartPanel`), while its feature is on. */
function startPanelModule(): NonNullable<Extensions['modules']>[number] | undefined {
  const on = enabledFeatures();
  return (ext.modules ?? []).find((m) => m.startPanel && m.features.some((f) => on.has(f.id)));
}
/** `afterCall` for a `ready`: this participant's ticket, when a page after the call is on. */
function afterCallField(room: Room, p: Participant): { afterCall?: string } {
  return afterCallModule() ? { afterCall: ticketFor(room, p) } : {};
}
/** Functions of loaded modules that hear the call (ports `CallAudioFunction`), by `<module>/<id>` —
 *  while the module's feature is on and the module says it can run. */
function callAudioFunctions(): Map<string, import('./core/ports').CallAudioFunction> {
  const on = enabledFeatures();
  const out = new Map<string, import('./core/ports').CallAudioFunction>();
  for (const m of ext.modules ?? []) {
    if (!m.callAudio?.length || !m.features.some((f) => on.has(f.id))) continue;
    for (const f of m.callAudio) {
      try { if (f.available && !f.available()) continue; } catch { continue; }
      out.set(`${m.id}/${f.id}`, f);
    }
  }
  return out;
}
const callAudio = createCallAudio({
  functions: callAudioFunctions,
  // By the links alone, not by `confirmed`: that can be taken back while the connection stays.
  inCall: (room) => room.participants.filter((p) => room.participants.some((q) => q !== p && isLinked(room, p, q))),
  atGate: (p) => !(p.verified && p.confirmed),
  send: (p, msg) => send(p.ws, msg),
  displayName: fullName,
  hasWallet: (p) => p.claims !== undefined && Object.keys(p.claims).length > 0,
  log: (room, line) => console.log(`[call-audio] ${line} room=${auditHash('room', room.id)}`),
});
function hostSignInLinks(): import('./core/ports').HostSignInLink[] {
  const on = enabledFeatures();
  return (ext.modules ?? []).filter((m) => m.hostSignIn && m.features.some((f) => on.has(f.id))).map((m) => m.hostSignIn!);
}
/** All lines a participant sees above the picture, as one message: whatever the page showed is replaced. */
function sendStatuses(p: Participant): void { send(p.ws, { type: 'action-statuses', items: statusesOf(p) }); }
/** A participant left: their open actions end, and the other side is told. */
function endRunsOf(p: Participant): void {
  endStatusesOf(p).forEach(sendStatuses);
  for (const r of runsOf(p)) {
    endRun(r);
    const other = r.host === p ? r.guest : r.host;
    send(other.ws, { type: r.host === p ? 'action-cancelled' : 'action-aborted', runId: r.id, from: r.guest.peerId, title: r.title });
  }
}
setInterval(() => {
  for (const r of sweepRuns()) {
    send(r.host.ws, { type: 'action-aborted', runId: r.id, from: r.guest.peerId, title: r.title });
    send(r.guest.ws, { type: 'action-cancelled', runId: r.id, title: r.title });
  }
  sweepTickets();
}, 60_000).unref();
function moduleRouter(mod: NonNullable<Extensions['modules']>[number]): express.Router {
  let r = moduleRouters.get(mod.id);
  if (!r) {
    r = express.Router();
    try { mod.routes!(r, moduleContext(mod.id)); }
    catch (e: any) { console.error(`[modules] ${mod.id}: its routes failed to register:`, e?.message || e); r = express.Router(); }
    moduleRouters.set(mod.id, r);
  }
  return r;
}
/** Routes are set up with the first request to them. A module that hears the call cannot wait for
 *  one: what people agree to comes from the settings it reads there. */
function beginCallAudioModules(): void {
  const on = enabledFeatures();
  for (const m of ext.modules ?? []) if (m.callAudio?.length && m.routes && m.features.some((f) => on.has(f.id))) moduleRouter(m);
}
app.use((req, res, next) => {
  const [, first, second] = req.path.split('/');
  const mod = first === 'modules'
    ? ext.modules?.find((m) => m.id === second)
    : ext.modules?.find((m) => m.clientAliases.includes(first));
  if (!mod?.routes) return next();
  const on = enabledFeatures();
  if (!mod.features.some((f) => on.has(f.id))) return next();
  const prefix = first === 'modules' ? `/modules/${second}` : `/${first}`;
  const original = req.url;
  req.url = req.url.slice(prefix.length) || '/';
  moduleRouter(mod)(req, res, (err?: any) => { req.url = original; next(err); });
});

// The native app fetches these read-only, credential-free endpoints from its local
// bundle origin (e.g. https://localhost) — allow that cross-origin read. `*` is safe
// here: no cookies, no per-user data, everything below is public to any web visitor.
const publicCors: express.RequestHandler = (_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
};

/**
 * Liveness — and how much would be destroyed by a restart.
 *
 * `activeRooms` exists because room state lives in this process (see ./rooms: `const rooms = new
 * Map()`). A redeployment therefore drops every call in progress, silently, mid-sentence. With
 * many instances this has to be something a deployment can ASK, so a rollout can wait for a quiet moment per instance instead of taking a
 * guess for all of them.
 *
 * Deliberately a count and nothing else: no room ids, no participants, no timestamps. This
 * endpoint is public (the Docker HEALTHCHECK calls it from inside the container, monitoring from
 * outside), and "how many calls are happening right now" is already close enough to the edge.
 */
app.get('/health', publicCors, (_req, res) => {
  // `null` when the configured store cannot report it (an older Pro build). A rollout must
  // treat that as "cannot confirm it is quiet", not as zero.
  const activeRooms = ext.roomStore.activeCount ? ext.roomStore.activeCount() : null;
  // Calls, not rooms: what a rollout waits for (see ./rooms, activeCallCount). Absent where the
  // store cannot say — the rollout then reads activeRooms, as before.
  const activeCalls = ext.roomStore.activeCalls ? ext.roomStore.activeCalls() : undefined;
  res.json({ ok: true, publicUrl: PUBLIC_URL, activeRooms, ...(activeCalls === undefined ? {} : { activeCalls }) });
});

// ICE configuration for the browser. Serves STUN plus, when a TURN relay is configured
// (TURN_URL + TURN_SECRET), SHORT-LIVED TURN-REST credentials derived per request from
// the shared secret (coturn `use-auth-secret`): no long-term credentials are stored or
// shipped to the client. Without an own TURN, falls back to a public relay so zero-config
// cross-network calls keep working (unreliable — configure your own coturn for production).
const TURN_URL = (process.env.TURN_URL || '').trim();       // e.g. turn:call.example.org:3478
/**
 * TURN over TLS, usually on 443 — e.g. `turns:turn.example.org:443?transport=tcp`.
 *
 * The reason is the corporate-network case: there, outbound UDP is often blocked entirely and
 * TCP limited to 80/443. The regular relay port 3478 then fails, whether UDP or TCP, and the
 * call cannot be established. Over 443 the traffic looks like HTTPS and passes most filters.
 *
 * Uses the same secret and the same short-lived credentials as `TURN_URL`; it is the same
 * coturn, just a different route to it. Without this variable no TLS route is advertised — an
 * unset value must never advertise an unreachable server.
 */
const TURN_TLS_URL = (process.env.TURN_TLS_URL || '').trim();
const TURN_SECRET = (process.env.TURN_SECRET || '').trim();
// Credential lifetime, seconds. 6 h since 2026-11-05 (was 24 h): /ice answers anyone, so whatever it
// hands out is a day's free relay for whoever asks. 6 h still outlasts any call — coturn checks the
// timestamp on every refresh, so a call longer than this would lose its relay.
const TURN_TTL = Number(process.env.TURN_TTL || 21600);
// STUN_URLS (comma-separated) replaces the defaults; `none` advertises no STUN server at all.
const STUN_DEFAULT = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const STUN_RAW = (process.env.STUN_URLS || '').trim();
const STUN_LIST = STUN_RAW.split(',').map((u) => u.trim()).filter(Boolean);
const STUN_URLS = STUN_RAW.toLowerCase() === 'none' ? [] : (STUN_LIST.length ? STUN_LIST : STUN_DEFAULT);
// The public relay below is a third party with shared credentials; TURN_PUBLIC_FALLBACK=off
// removes it (default on, as before).
const TURN_PUBLIC_FALLBACK = (process.env.TURN_PUBLIC_FALLBACK || '').trim().toLowerCase() !== 'off';
const FALLBACK_TURN = [
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];
// Limited per client IP (default 120 per 10 minutes, EUDI_RATE_LIMIT_ICE; 0 = off). Credentials are
// not bound to a room yet: the page and every app build already in use fetch /ice before joining
// (network check, camera test, phone pairing). Binding them would cut those apps off TURN.
const RATE_LIMIT_ICE = rateLimitFromEnv('EUDI_RATE_LIMIT_ICE', 120);
app.get('/ice', publicCors, rateLimit(RATE_LIMIT_ICE), (_req, res) => {
  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = (STUN_URLS.length ? [{ urls: STUN_URLS }] : []);
  if (TURN_URL && TURN_SECRET) {
    // TURN REST: username = "<unix-expiry>:<name>", credential = base64(HMAC-SHA1(secret, username)).
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL}:eudi`;
    const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: [TURN_URL, `${TURN_URL}?transport=tcp`], username, credential });
    // TLS route LAST: the browser tries entries in order, and relaying over 443 is the
    // slowest path (TLS handshake, TCP overhead, everything through a proxy). It should apply
    // when nothing else works — not be preferred.
    if (TURN_TLS_URL) iceServers.push({ urls: [TURN_TLS_URL], username, credential });
  } else if (TURN_PUBLIC_FALLBACK) {
    iceServers.push(...FALLBACK_TURN);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers, ttl: TURN_TTL });
});

// What the generated privacy notice says about this instance (./privacy-notice). Read from the
// same values the routes use, so the page cannot describe a configuration that is not running.
function privacyFacts(): PrivacyFacts {
  const features = enabledFeatures();
  let verifier: string | null = null;
  if (!VERIFIER_OFF) {
    try { verifier = new URL(process.env.EUDIPLO_BASE_URL || '').hostname || null; } catch { verifier = null; }
  }
  return {
    attributes: ALLOWED_PID_ATTRIBUTES,
    stun: STUN_URLS,
    turn: TURN_URL && TURN_SECRET
      ? { art: 'eigen', host: TURN_URL.replace(/^turns?:/i, '').split(/[:?]/)[0] }
      : TURN_PUBLIC_FALLBACK ? { art: 'oeffentlich' } : { art: 'keiner' },
    verifier,
    usage: !!(process.env.EUDI_USAGE_FILE || '').trim(),
    invites: features.has('planned-invites'),
    hostList: hostGateActive(),
    inCallCredentials: features.has('in-call-credentials'),
    modules: (ext.modules ?? []).map((m) => ({ id: m.id, titles: m.features.map((f) => f.title), privacy: m.privacy })),
  };
}

/** The privacy notice built from datenschutz.json, or null when there is none (or it is broken). */
function generatedPrivacyNotice(): string | null {
  if (!OPERATOR) return null;
  const d = readPrivacy(OPERATOR);
  if (!d || !('details' in d)) return null;
  const i = readImprint(OPERATOR);
  const imprint = i && 'imprint' in i ? i.imprint : null;
  // Without an imprint the controller has to be named in the file itself.
  if (!imprint && !d.details.verantwortlich) return null;
  return renderPrivacy(fs.readFileSync(path.join(__dirname, '..', 'public', 'datenschutz.html'), 'utf8'), d.details, imprint, privacyFacts());
}

// Which features this instance enables — the browser hides optional UI unless listed.
// The core's capabilities, plus those the loaded modules declare in their manifests
// (ext.enabledFeatures). The edition does not add anything here: a capability without the code
// that implements it would be a promise this instance cannot keep.
function enabledFeatures(): Set<string> {
  const enabled = new Set<string>(COMMUNITY_FEATURE_IDS);
  for (const id of ext.enabledFeatures) enabled.add(id);
  // Config-gate: only advertise the wallet pass when a signing certificate is set up,
  // so the client button never dead-ends on an unconfigured instance.
  if (!walletPassConfigured()) enabled.delete('wallet-pass');
  // Without a signing secret this instance can neither issue nor verify invitations — so it
  // stays with a plain room link, rather than promising an appointment link that carries
  // nothing after the next restart.
  if (!inviteConfigured()) enabled.delete('planned-invites');
  // The two signature capabilities rest on ports that only a module can fill. A module that
  // declares one but does not deliver the port must not get it advertised — the AGPL core has
  // nothing that could sign qualified or certify a device key.
  if (!ext.qualifiedSigner) enabled.delete('qes-csc');
  if (!ext.certificateIssuer) enabled.delete('qes-device');
  // Without a verifier nothing that rests on a verified identity exists (./core/verifier-mode).
  if (VERIFIER_OFF) for (const id of NEEDS_VERIFIER) enabled.delete(id);
  // LAST: the operator's off switch. After the config gates, so that it also applies when a
  // module contributed a capability via ext.enabledFeatures — the operator's decision
  // takes precedence over everything else. UNSWITCHABLE is already filtered out in
  // parseFeaturesOff (see ./core/features).
  for (const id of FEATURES_OFF.off) enabled.delete(id);
  return enabled;
}
/**
 * The call counter's sums (./usage), for an operator who wants to show them on their website —
 * `EUDI_USAGE_PUBLIC=on`. Off by default, and then this answers 404 like any unknown path: usage is
 * between the operator and whoever runs the instance unless the operator says otherwise.
 */
const USAGE_PUBLIC = /^(1|on|true|yes)$/i.test((process.env.EUDI_USAGE_PUBLIC || '').trim());
// EUDI_USAGE_PUBLIC_SINCE=YYYY-MM: publish only from that month on — say, from a launch, when the
// months before were the operator's own tests. A value that is no month is ignored, and said so.
const USAGE_PUBLIC_SINCE = (() => {
  const v = (process.env.EUDI_USAGE_PUBLIC_SINCE || '').trim();
  if (!v) return null;
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) return v;
  console.warn(`[usage] EUDI_USAGE_PUBLIC_SINCE=${v.slice(0, 20)} ignored: expected YYYY-MM`);
  return null;
})();
app.get('/usage/totals', publicCors, (_req, res, next) => {
  if (!USAGE_PUBLIC) return next();
  res.set('Cache-Control', 'public, max-age=60');
  res.json(usageTotals(undefined, USAGE_PUBLIC_SINCE));
});

app.get('/capabilities', publicCors, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  // `edition` is the EFFECTIVE edition the client gates on (promo raises it to pro).
  // `configuredEdition` + `promo` stay honest about WHY Pro is on. The client only reads
  // `enabled`, so unlocking Pro during the promo needs no client change.
  // `policy` publishes the WRP scope (allowed attributes, purpose binding, retention,
  // enforcement mode) so the client renders its checkbox group FROM the server's whitelist
  // instead of a hard-coded copy that could drift — and so an integrator can read the
  // scope before sending a request that would be narrowed or refused.
  res.json({
    edition: EDITION, configuredEdition: CONFIGURED_EDITION, promo: PROMO_ALL_PRO,
    enabled: [...enabledFeatures()],
    // Which modules run here, and in which version — so `npm run check:instances` can compare a
    // running instance against what it is meant to run. Id and version only: no paths.
    modules: (ext.modules ?? []).map((m) => ({ id: m.id, version: m.version })),
    // Whether a host can start actions in a call (./call-actions) — the client shows "Aktionen"
    // only then. What they are is asked in the call (they depend on the module's state).
    actions: callActions().length > 0,
    // Functions that hear the call once everybody in it agreed (./call-audio): what a page may
    // offer to start, and by whom. Empty: nothing on this instance ever hears a call.
    callAudio: describeCallAudio(callAudioFunctions()),
    // 'none' = no wallet verification on this instance (EUDI_VERIFIER=none): the client fixes
    // both sides to anonymous and shows a permanent "test mode" banner. Enforced here, not there.
    verifier: VERIFIER_OFF ? 'none' : 'eudiplo',
    // Does this instance require sign-in before someone can host? The client then shows a
    // SIGN-IN page instead of the setup form. Without this it would keep showing a "what do I
    // share" choice that does not exist — the attributes are enforced, and anyone unticking
    // them is refused without learning why.
    hostLogin: hostGateActive(),
    // Further ways to sign in as host that modules offer (ports `HostSignInLink`) — only with a
    // host list, and only while the module's feature is on.
    hostSignIn: hostGateActive() ? hostSignInLinks() : [],
    // A module's page after the call (ports `AfterCallPage`), shown under the end message of a
    // call that was held. Null when none is on.
    afterCall: (() => { const m = afterCallModule(); return m ? { path: m.afterCall!.path } : null; })(),
    // A module's content at the start of a call (ports `StartPanel`): the script the client
    // imports. Null when none is on.
    startPanel: (() => { const m = startPanelModule(); return m ? { script: m.startPanel!.script } : null; })(),
    // Who the wallet will name as asking, when that is not who the page appears to be (see
    // ./relying-party). The client states it above the QR code. Always present, so a client
    // never has to guess from the absence of a field whether disclosure applies.
    relyingParty: RELYING_PARTY,
    // Set when the operator marked this instance as a test: the client shows a permanent banner.
    testInstance: TEST_INSTANCE,
    // Which operator pages this instance actually has (see ./operator-pages). The footer links
    // them only when they exist: a "Presse" link that 404s is worse than no link, and a
    // self-hoster who has not written a press page must not appear to have one. Resolved live,
    // so a page dropped into the directory shows up without a restart.
    operatorPages: OPERATOR
      ? OPERATOR_PAGES.filter((x) => resolveOperatorPage(OPERATOR, `/${x}`) !== null
        || (x === 'impressum' && (() => { const i = readImprint(OPERATOR); return !!i && 'imprint' in i; })())
        || (x === 'datenschutz' && generatedPrivacyNotice() !== null))
      : [],
    // Media the operator provides (see ./operator-pages). An operator's own pages can use
    // this to tell whether a file is there before pointing a <video> at it — otherwise a
    // missing file shows a broken player rather than nothing.
    operatorMedia: OPERATOR ? availableMedia(OPERATOR) : [],
    // Whether "/" is the operator's own page rather than the application. Announced for the
    // same reason as the pages: so a client can tell without probing.
    operatorHome: OPERATOR ? resolveOperatorHome(OPERATOR) !== null : false,
    policy: policyDescriptor(),
    // The operator's choices for the setup (./operator-ui): preselection, quick picks, wording.
    // Already reduced to this instance's attributes; null without a file or with an invalid one.
    ui: operatorUi(),
  });
});

/** ./operator-ui, read per request; an invalid file is logged once per distinct reason. */
let operatorUiFehler: string | null = null;
function operatorUi() {
  const r = readOperatorUi(OPERATOR ? OPERATOR.dir : null, policyDescriptor().allowedAttributes);
  const fehler = r && 'fehler' in r ? r.fehler : null;
  if (fehler && fehler !== operatorUiFehler) console.warn(`oberflaeche.json wird nicht verwendet: ${fehler}`);
  operatorUiFehler = fehler;
  return r && 'ui' in r ? r.ui : null;
}

/**
 * The WRP policy on its own endpoint — a stable, cacheable reference an auditor or
 * integrator can cite without parsing the capability payload. Same descriptor.
 */
app.get('/wrp-policy', publicCors, (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(policyDescriptor());
});

// Every policy this build knows (src/wrp-policy.ts policyCatalog) — the menu an operator selects
// EUDI_WRP_POLICY from. Public like /wrp-policy: it is source code, published.
app.get('/wrp-policies', publicCors, (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  // `ownRegistration`: the name to select when purpose and attributes come from the party's own
  // registration certificate instead of this list.
  res.json({ policies: policyCatalog(), ownRegistration: OWN_REGISTRATION });
});

// The in-call credential catalog (display data only — labels + field names, no DCQL
// internals). Community answers with an empty list; the client then hides the UI, and
// the server-side handlers below refuse regardless (hard gate).
app.get('/credential-catalog', publicCors, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ credentials: enabledFeatures().has('in-call-credentials') ? publicCatalog() : [] });
});

// Signature providers for the in-call QES ceremony. Hard
// edition gate like the credential catalog: CSC/QTSP entries (incl. their OAuth client
// config) only leave the server when the Pro `qes-csc` feature is active — Community
// always gets the mock provider only (demo signature, not legally binding).
app.get('/signature-providers', publicCors, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const features = enabledFeatures();
  res.json({
    providers: publicSignatureProviders(
      features.has('qes-csc'),
      features.has('qes-device') ? (ext.signatureProviders ?? []) : [],
    ),
  });
});

// Room size: full mesh with the `multi-party` capability (Community);
// 1:1 when the operator switches it off. See src/rooms.ts + maxParticipants() in src/server.ts for realistic limits per call mode.
const MAX_PARTICIPANTS_MESH = Math.max(2, Number(process.env.EUDI_MAX_PARTICIPANTS || 5));
function isMultiParty(): boolean { return enabledFeatures().has('multi-party'); }
function maxParticipants(): number {
  return isMultiParty() ? MAX_PARTICIPANTS_MESH : 2;
}

// Audit event for an in-call credential request (claim KEYS only, never values).
// `role`/`clientId` identify the TARGET; `requestedBy` the requesting host.
function credentialAudit(r: CredentialRequest, type: VerificationEventType, claimKeys: string[]): VerificationEvent {
  const ev: VerificationEvent = {
    type, at: new Date().toISOString(),
    roomId: r.room.id, role: r.target.role, clientId: r.target.clientId,
    attrs: r.credential.claims.map(claimKey), claimKeys,
    credentialId: r.credential.id, requestedBy: r.requester.clientId,
  };
  recordVerification(ev);
  return ev;
}

// Webhook branch for an IN-CALL credential request session (Pro). Same token check as
// the gate; claims are extracted via the CATALOG paths (not the PID normalizer) and the
// values go to the REQUESTER only — never into the room broadcast or the logs.
async function handleCredentialWebhook(r: CredentialRequest, req: express.Request, res: express.Response): Promise<void> {
  const presented = String(req.query.t || '');
  const a = Buffer.from(presented);
  const b = Buffer.from(r.webhookToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    console.warn('[webhook] rejected in-call credential callback: bad/missing token');
    res.status(401).send('unauthorized');
    return;
  }
  // The body is only the trigger; the result is read back from the verifier (see
  // confirmedPresentation in ./eudiplo for why a token-carrying callback is not enough).
  const payload = await confirmedPresentation(req.body, r.verifierSessionId);
  if (!payload) { dropStaleCallback(req.body, 'in-call credential'); res.status(200).send('OK'); return; }
  // The request ended (declined, expired, a second copy of this callback) while we asked.
  if (isFinished(r)) { res.status(200).send('OK'); return; }
  // Either side may have left meanwhile; the value goes to nobody then.
  if (!r.room.participants.includes(r.target) || !r.room.participants.includes(r.requester)) {
    finishRequest(r, 'expired');
    credentialAudit(r, 'credential-expired', []);
    res.status(200).send('OK');
    return;
  }
  if (typeof payload.session === 'string' && payload.session) r.verifierSessionId = payload.session;
  const claims = extractCatalogClaims(r.credential, payload);
  // Success needs a positive signal AND every mandatory claim — a partial presentation
  // the requester can't use must not light up a green badge.
  const ok = isVerificationSuccess(payload, Object.keys(claims).length) && hasMandatoryClaims(r.credential, claims);
  if (ok) {
    finishRequest(r, 'presented');
    // Display rows ordered by catalog declaration; only declared claims are picked up.
    const display = r.credential.claims
      .filter((cl) => claimKey(cl) in claims)
      .map((cl) => ({ name: cl.name, value: claims[claimKey(cl)] }));
    (r.target.presentedCredentials ??= []).push({
      credentialId: r.credential.id, label: r.credential.label,
      forPeerId: r.requester.peerId, claims: display, at: new Date().toISOString(),
    });
    console.log(`[webhook] in-call credential ${r.credential.id} presented, claims=[${Object.keys(claims).join(',')}]`);
    const ev = credentialAudit(r, 'credential-presented', Object.keys(claims));
    firePlugins((p) => p.onVerified?.(ev));
    send(r.requester.ws, {
      type: 'credential-presented', requestId: r.requestId, from: r.target.peerId,
      credentialId: r.credential.id, label: r.credential.label, claims: display,
    });
    send(r.target.ws, { type: 'credential-presented-ack', requestId: r.requestId, credentialId: r.credential.id, label: r.credential.label });
    broadcastStatus(r.room); // requester re-renders badges from status (resume-safe)
  } else {
    if (isVerificationSuccess(payload, Object.keys(claims).length)) {
      console.warn(`[webhook] in-call credential ${r.credential.id}: ok-status but mandatory claims missing — payload shape unknown?`);
    }
    finishRequest(r, 'failed');
    console.log(`[webhook] in-call credential ${r.credential.id} presentation failed${failureLogSuffix(payload)}`);
    credentialAudit(r, 'credential-failed', []);
    send(r.requester.ws, { type: 'credential-failed', requestId: r.requestId, from: r.target.peerId, label: r.credential.label });
    send(r.target.ws, { type: 'credential-failed', requestId: r.requestId, label: r.credential.label });
  }
  res.status(200).send('OK');
}

// EUDIPLO posts the verification result here once the wallet has responded.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** At most 30 purges for late, unknown callbacks per minute. */
const lateWebhooks: number[] = [];
function lateWebhookBudget(now = Date.now()): boolean {
  while (lateWebhooks.length && now - lateWebhooks[0] > 60_000) lateWebhooks.shift();
  if (lateWebhooks.length >= 30) return false;
  lateWebhooks.push(now);
  return true;
}

/** A callback for an offer that was replaced since: its session may still hold claims, so it is
 *  deleted like any other late result (budgeted, see lateWebhookBudget). */
function dropStaleCallback(body: any, what: string): void {
  console.log(`[webhook] ${what}: callback for a replaced offer ignored`);
  const stale = String((body || {}).session || '');
  if (UUID_RE.test(stale) && lateWebhookBudget()) purgeVerifierSession(stale, 'reissued');
}

app.post('/webhook/:sessionId', (req, res) => {
  handleWebhook(req, res).catch((e) => {
    console.error('[webhook] handler failed:', e instanceof Error ? e.message : e);
    if (!res.headersSent) res.status(500).send('error');
  });
});

async function handleWebhook(req: express.Request, res: express.Response): Promise<void> {
  // A module's presentation outside a call (./presentations) — its own registry, random UUIDs.
  if (await handlePresentationWebhook(req, res, { record: recordVerification })) return;
  // In-call credential sessions live in their own registry (disjoint UUID namespaces).
  const credentialRequest = requestBySession(req.params.sessionId);
  if (credentialRequest) {
    await handleCredentialWebhook(credentialRequest, req, res);
    return;
  }
  const hit = ext.roomStore.findBySession(req.params.sessionId);
  if (!hit) {
    console.warn(`[webhook] no participant for session (left the room?)`);
    // A wallet that answers after the person left: the result now sits at the verifier, and
    // nobody here will ever ask for it. Delete it rather than leave it to the verifier's TTL
    // (audit #7). Only a UUID-shaped id, and at most a few per minute: the delete is scoped to
    // our own tenant and the id unguessable, so a forged callback can at worst make us delete
    // nothing — but it must not turn this endpoint into a way to make us call the verifier.
    const late = String((req.body || {}).session || '');
    if (UUID_RE.test(late) && lateWebhookBudget()) purgeVerifierSession(late, 'left');
    // 200, not 404: nothing is wrong, and nobody will come back for it. EUDIPLO 11 repeats a
    // callback until it gets a 2xx, for up to three days by default.
    res.status(200).send('OK');
    return;
  }
  const { room, participant } = hit;

  // Authenticate the callback: the token was embedded in the webhook URL we handed
  // to EUDIPLO; a forged POST that only knows the sessionId won't have it. Constant-
  // time compare to avoid leaking the token via timing.
  const presented = String(req.query.t || '');
  const a = Buffer.from(presented);
  const b = Buffer.from(participant.webhookToken);
  // An EMPTY token is never valid: without this check an empty `?t=` would succeed against an
  // empty stored value (two empty buffers are equal in length and content). Security must not
  // depend on nobody ever clearing the token.
  if (!presented || !participant.webhookToken || a.length !== b.length || !timingSafeEqual(a, b)) {
    console.warn(`[webhook] rejected ${participant.role}: bad/missing token`);
    res.status(401).send('unauthorized');
    return;
  }

  const wsAlive = participant.ws.readyState === participant.ws.OPEN;
  console.log(`[webhook] matched ${participant.role} (${participant.clientId.slice(0, 8)}) wsAlive=${wsAlive}`);
  // The body is only the trigger. What counts is what the verifier itself recorded — read back
  // over the authenticated API (see confirmedPresentation in ./eudiplo): a valid token proves
  // that the caller knows the URL, not that a wallet presented anything.
  const known = participant.verifierSessionId;
  const payload = await confirmedPresentation(req.body, known);
  if (!payload) {
    dropStaleCallback(req.body, participant.role);
    res.status(200).send('OK');
    return;
  }
  // The world may have moved on while we asked: the participant left, a newer offer replaced
  // this one, or a second copy of this very callback was handled first (the token rotates on
  // success, and a failure replaces the offer). Deciding twice would record two verifications.
  if (ext.roomStore.findBySession(req.params.sessionId)?.participant !== participant
    || participant.verifierSessionId !== known || participant.webhookToken !== presented) {
    console.log(`[webhook] ${participant.role}: superseded while the result was read back`);
    res.status(200).send('OK');
    return;
  }

  settlePresentation(room, participant, payload, publicOriginFrom(req));
  res.status(200).send('OK');
}

/**
 * Act on what the verifier recorded for a participant's current offer — reached from its callback,
 * or from watchWalletFetch when that callback never came. Synchronous on purpose: whoever gets here
 * first settles the offer, and the other finds it replaced.
 */
function settlePresentation(room: Room, participant: Participant, payload: Record<string, unknown>, origin: string): void {
  // Attributes this participant is asked to present. Nothing else in the answer is kept.
  const attrs = attrsFor(room, participant);
  const claims: Record<string, any> = Object.fromEntries(
    Object.entries(normalizeClaims(payload)).filter(([k]) => (attrs as readonly string[]).includes(k)),
  );
  // Which format actually arrived? Not determinable → undefined.
  const presented = detectPresentedProfile(payload, selectedProfiles());
  // Require a POSITIVE proof of a successful presentation (see isVerificationSuccess), and every
  // attribute that was asked for (see missingClaims).
  // normalizeClaims maps any format (mdoc / SD-JWT / …) onto the canonical claim keys.
  const completed = isVerificationSuccess(payload);
  const missing = completed ? missingClaims(attrs, claims, presented) : [];
  const success = completed && !missing.length;
  // The session that was read back. Normally the id noted with the offer; for an offer whose
  // response carried no id it is the one the callback named, and noting it keeps the purge working.
  if (typeof payload.session === 'string' && payload.session) participant.verifierSessionId = payload.session;

  if (success) {
    // ZERO RETENTION, and this is the line that makes the phrase true: everything this
    // service will ever know about the presentation has just been read out of `payload`.
    // The verifier's copy — the only persisted one anywhere in this architecture — goes
    // now, not when its TTL expires. Before the host gate below, because a refused host
    // must not leave their claims behind either. See ./verifier-session.
    purgeVerifierSession(participant.verifierSessionId, 'verified');
    participant.verifierSessionId = undefined;
    // REPLAY PROTECTION: the token is consumed from here on. Otherwise both sessionId AND
    // webhookToken would stay valid indefinitely after a successful check — an intercepted
    // callback could be replayed any number of times. The attribute values would stay
    // filtered by the whitelist, so this is not about a data leak but about the RECORD:
    // `recordVerification` and the host gate would run again each time. An audit record
    // showing more events than actually happened is worthless as evidence.
    //
    // Rotated rather than cleared: an empty token would be valid against an empty `?t=` (see
    // above). The FAILURE path deliberately does not rotate — there `reissueAuthOffer` renews
    // the offer under the same session, so the token must stay valid. The in-call credential
    // branch does the same by removing the session entirely in `finishRequest()`.
    participant.webhookToken = randomUUID();
    participant.verified = true;
    // Channel binding: EUDIPLO fails a presentation whose KB-JWT does not carry the
    // transaction_data hashes, or carries them wrongly (sdjwtvcverifier.service.ts). A success
    // AFTER the binding was sent is therefore the proof that the wallet signed exactly this
    // DTLS fingerprint — nothing needs recomputing here.
    participant.channelBound = participant.pendingBinding === true;
    participant.pendingBinding = undefined;
    // `claims` came through normalizeClaims, which copies an allow-list of whitelisted
    // keys — so an over-disclosing presentation cannot widen what we hold here. This
    // object lives in process memory only (see rooms.ts) and is never persisted.
    participant.claims = claims;
    // Derived attributes are computed AFTER the cryptographic check, from the server's own salt —
    // never taken from the payload, so a wallet cannot dictate its own pseudonym.
    if (attrs.some(isDerived)) {
      participant.claims.pseudonym_id = derivePseudonym(room.id, participant.clientId);
    }
    // Prefer claims read from the expected credential path over a whole-payload search.
    // Under 'pid-full-sandbox' the name arrives inside `pid_all`.
    const given = claims.given_name ?? claims.pid_all?.given_name;
    const family = claims.family_name ?? claims.pid_all?.family_name;
    participant.givenName = given != null ? String(given) : undefined;
    participant.familyName = family != null ? String(family) : undefined;
    // Log only which claim KEYS were presented — never PID values (privacy/DSGVO).
    console.log(`[webhook] ${participant.role} verified, claims=[${Object.keys(claims).join(',')}] kanalgebunden=${participant.channelBound ? 'ja' : 'nein'}`);

    // Host gate (tenant instance, see ./host-gate). HERE and not earlier: the verified name
    // is only known now. Anyone not listed is removed from the room — otherwise an
    // unauthorised host would stay seated while the citizen waits, leaving the room in a
    // half-established state.
    // Checked at the sign-in, and again whenever a signed-in host shows both names in a call: the
    // person presenting must then be on the list too. A host who shows less — or nothing — has
    // met the list at the sign-in already.
    const signingIn = participant.role === 'caller' && hostGateActive() && !participant.admitted;
    const showsBothNames = !!(participant.familyName && participant.givenName);
    if (participant.role === 'caller' && (signingIn || showsBothNames) && !mayHost(participant.familyName, participant.givenName)) {
      console.log(`[host-gate] host refused room=${auditHash('room', room.id)} — not on the allowlist`);
      // The event yes, the name no: a refusal must not become the place where PID values
      // suddenly appear in the log.
      recordAudit({
        event: 'host-denied', status: 'refused',
        roomId: room.id, clientId: participant.clientId, role: participant.role, attrs,
      });
      send(participant.ws, { type: 'host-denied' });
      endSeatAuthority(participant);
      const peers = ext.roomStore.peersOf(room, participant);
      purgeVerifierSession(participant.verifierSessionId, 'left');
      ext.roomStore.remove(room, participant);
      participantLeft(room, room.participants.length);
      for (const peer of peers) send(peer.ws, { type: 'peer-left', from: participant.peerId });
      if (peers.length) broadcastStatus(room);
      return;
    }
    // SIGN-IN, not yet the call. On a gated instance the host's first presentation only admits
    // them (they met the list); it is not the identity their guest will see. So nothing of it is
    // kept: no claims, no names, no `verified` — and none of the modules hear of it, because a
    // module reacting to `onVerified` would take a sign-in for a checked call. The tab gets a
    // token that spares the sign-in on the next page load (./host-session), and a fresh offer
    // follows at once for the presentation that belongs to the call.
    if (participant.role === 'caller' && hostGateActive() && !participant.admitted) {
      const session = mintHostSession(participant.familyName ?? '', participant.givenName ?? '');
      participant.admitted = true;
      // Identified for the call only if the call asks for nothing (the host stays anonymous):
      // then there is no second presentation. Otherwise the offer below is for the call.
      participant.verified = !requiresWalletPresentation(room.disclosedAttrs);
      participant.claims = undefined;
      participant.givenName = undefined;
      participant.familyName = undefined;
      participant.channelBound = false;
      console.log(`[host-gate] host signed in room=${auditHash('room', room.id)}`);
      recordAudit({
        event: 'host-admitted', status: 'success',
        roomId: room.id, clientId: participant.clientId, role: participant.role, attrs,
      });
      send(participant.ws, { type: 'host-admitted', session });
      broadcastStatus(room);
      maybeConnect(room);
      void reissueAuthOffer(participant, room, origin);
      return;
    }
    // The format goes into the audit record — mdoc and SD-JWT VC differ considerably in verifier
    // maturity, so the trust path belongs in the evidence.
    const ev: VerificationEvent = {
      type: 'verified', at: new Date().toISOString(),
      roomId: room.id, role: participant.role, clientId: participant.clientId,
      attrs, claimKeys: Object.keys(claims),
      credentialFormat: presented?.format, profileId: presented?.id,
    };
    recordVerification(ev);
    firePlugins((p) => p.onVerified?.(ev));
    broadcastStatus(room);
    maybeConnect(room);
  } else {
    console.log(`[webhook] ${participant.role} verification failed${missing.length ? ` (incomplete: ${missing.join(',')})` : failureLogSuffix(payload)}`);
    recordVerification({
      type: 'verification-failed', at: new Date().toISOString(),
      roomId: room.id, role: participant.role, clientId: participant.clientId,
      attrs, claimKeys: [],
    });
    send(participant.ws, { type: 'auth-failed' });
    // An offer is consumed by EUDIPLO after ONE attempt ("The presentation offer has already
    // been used"). Without renewal the page would keep showing the same dead QR code — the
    // retry could not possibly succeed.
    void reissueAuthOffer(participant, room, origin);
  }
}

// The operator's own site (see ./operator-pages): short paths, root files, redirects, 404 page.
// Registered AFTER every route of the application on purpose — a file in the operator's directory
// must never hide a function of the application, and placed here it cannot: anything the
// application answers never reaches this point. Without EUDI_OPERATOR_PAGES it is not registered
// and an unknown path ends in Express's plain 404.
if (OPERATOR) {
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const to = resolveOperatorRedirect(OPERATOR, req.path);
    if (to) { res.redirect(301, to); return; }
    const page = resolveOperatorSitePath(OPERATOR, req.path);
    if (page) { res.set('Cache-Control', 'no-cache').sendFile(page); return; }
    const notFound = resolveOperatorNotFound(OPERATOR);
    if (notFound && req.accepts('html')) {
      res.status(404).set('Cache-Control', 'no-cache').sendFile(notFound);
      return;
    }
    next();
  });
}

const server = http.createServer(app);

const MAX_WS_MESSAGE = 256 * 1024; // SDP/ICE are small; bound frame size against DoS.

// Reject cross-site WebSocket connections (CSWSH). A same-origin browser sends an
// Origin whose host matches the request Host; a foreign attacker page does not.
// Optional ALLOWED_ORIGINS (comma-separated) overrides the same-host heuristic.
// The native app (Capacitor shell) serves its bundle from a local origin and is
// allowed ADDITIVELY via EUDI_APP_ORIGINS (set to "" to refuse app clients).
const APP_ORIGINS = (process.env.EUDI_APP_ORIGINS ?? 'capacitor://localhost,https://localhost,ionic://localhost')
  .split(',').map((s) => s.trim()).filter(Boolean);
// Connections from the native app (Origin in APP_ORIGINS) — see walletReturnUrl.
const appSockets = new WeakSet<WebSocket>();
function wsOriginAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client (no Origin header)
  if (APP_ORIGINS.includes(origin)) return true;
  let originHost: string;
  try { originHost = new URL(origin).host; } catch { return false; }
  const allow = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allow.length) {
    return allow.some((a) => { try { return new URL(a).host === originHost; } catch { return a === origin; } });
  }
  const host = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim();
  return !!host && originHost === host;
}

const wss = new WebSocketServer({
  server,
  // Only here. On any path, a proxy rule for one path — /health, say, left open for monitoring
  // while the rest asks for a password — would be a way in for the whole signalling.
  path: '/',
  maxPayload: MAX_WS_MESSAGE,
  verifyClient: ({ req }, done) => {
    if (!fromProxy(req)) return done(false, 403, 'not through the proxy');
    if (wsOriginAllowed(req)) return done(true);
    console.warn(`[ws] rejected cross-origin connection from ${req.headers.origin}`);
    done(false, 403, 'origin not allowed');
  },
});

/**
 * Liveness check. Without it the server never notices an UNCLEAN disappearance: a closed
 * laptop lid, a dead spot or a killed browser produce no `close`, and the operating system
 * only gives up the TCP connection after hours. The seat would stay occupied that long and the
 * room would report "full" although nobody is there.
 *
 * Whoever fails to answer two consecutive pings counts as gone and is disconnected hard.
 * `terminate()` triggers a regular `close`, so the same paths apply afterwards as when closing
 * a tab: grace period, then the seat is free. Until then the socket is already not open, so
 * the ghost cleanup in joinRoom() can hand out the seat immediately — after at most
 * 2×HEARTBEAT_MS instead of hours.
 */
const HEARTBEAT_MS = 30_000;
const wsAlive = new WeakSet<WebSocket>();
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!wsAlive.has(ws)) { ws.terminate(); continue; }
    wsAlive.delete(ws); // must be re-set by a pong before the next sweep
    try { ws.ping(); } catch { /* socket already tearing down — the next sweep clears it */ }
  }
}, HEARTBEAT_MS);
// Do not keep the process alive (tests, clean shutdown).
heartbeat.unref?.();
wss.on('close', () => clearInterval(heartbeat));

// ---- helpers -------------------------------------------------------------

function send(ws: WebSocket, obj: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

// The public origin the wallet/EUDIPLO must reach us at. An explicit non-localhost
// PUBLIC_URL wins; otherwise derive it from the (Traefik/Coolify) proxy headers, so
// it just works behind whosit.eu without any env config.
const HOST_HEADER_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;
function publicOriginFrom(req: http.IncomingMessage): string {
  const env = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  // Honor an explicitly-set PUBLIC_URL (incl. http://localhost for local dev + the
  // EUDIPLO mock). Only a placeholder is ignored; when unset we derive from the proxy
  // headers so it just works behind a reverse proxy without any env config.
  if (env && !env.includes('CHANGE-ME')) return env;
  const h = req.headers;
  // On a WebSocket upgrade the forwarded proto is ws/wss; the webhook is plain
  // HTTP(S), so normalise it (wss -> https, ws -> http).
  let proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'wss') proto = 'https';
  else if (proto === 'ws') proto = 'http';
  if (proto !== 'http') proto = 'https';
  const host = String(h['x-forwarded-host'] || h['host'] || '').split(',')[0].trim();
  // A host name and an optional port, nothing else. The value comes from the client (through
  // the proxy) and is pasted into URLs; `evil.tld/x?` or `a@evil.tld` would turn the webhook
  // or wallet return address into something else entirely. What remains — a client naming
  // another host — is why the presentation result is read back from the verifier rather than
  // taken from the callback (see confirmedPresentation in ./eudiplo). Pin PUBLIC_URL to rule
  // it out entirely.
  if (host && HOST_HEADER_RE.test(host)) return `${proto}://${host}`;
  return env || `http://localhost:${PORT}`;
}

function fullName(p?: Participant): string {
  if (!p) return '';
  return [p.givenName, p.familyName].filter(Boolean).join(' ').trim();
}

/** The attributes THIS participant is on the hook for: a guest presents what the host
 *  requested, the host presents what it chose to disclose. Used for the offer and for
 *  every audit event about that participant. */
/** What a host presents to sign in on an instance with a host list: the request that yields the
 *  names the list holds under this policy — the two names, or `pid_all` (./wrp-policy). */
const SIGN_IN_ATTRS: SemanticAttr[] = [...HOST_NAME_ATTRIBUTES];

/**
 * What this participant presents now. A host on an instance with a host list who has not signed
 * in yet presents for the SIGN-IN — both names, whatever the room shows the guest. Once signed
 * in, the host shows what they chose for the call, like on any instance: anonymous included
 * (./host-session).
 */
function attrsFor(room: Room, p: Participant): SemanticAttr[] {
  if (p.role === 'caller' && hostGateActive() && !p.admitted) return SIGN_IN_ATTRS;
  return p.role === 'callee' ? room.requestedAttrs : room.disclosedAttrs;
}

/**
 * Forget what this participant presented and every request still open, because something else is
 * asked of them now. The callback address changes as well: an answer to the older request is then
 * unknown here, and its session is deleted at the verifier.
 */
function dropPresentation(p: Participant): void {
  p.verified = false;
  p.confirmed = false;
  p.claims = undefined;
  p.givenName = undefined;
  p.familyName = undefined;
  p.channelBound = false;
  p.pendingBinding = undefined;
  p.offer = undefined;
  p.offerSeq = (p.offerSeq ?? 0) + 1; // an offer being created right now is not kept either
  purgeVerifierSession(p.verifierSessionId, 'reissued');
  p.verifierSessionId = undefined;
  p.sessionId = randomUUID();
  p.webhookToken = randomUUID();
}

// Tell each participant about the room config + everyone's state. Actual values
// (names + claims) are withheld until ALL present have confirmed the review — before
// that each side only learns WHICH fields will be shared, never the contents.
/**
 * On an instance with a host list, a call needs a host who met it. The gate runs when the HOST
 * seat's presentation arrives (handleWebhook); a seat that is not the host's never meets it. So
 * without this, two people who followed a link into an empty room — both guests — or guests
 * beside a host who never verified could be put through and see each other's verified names on an
 * instance that only lets listed people hold calls (security audit 2026-11-11). A verified caller
 * on a gated instance has passed the gate: one who did not is removed from the room.
 */
function hasAdmittedHost(room: Room): boolean {
  if (!hostGateActive()) return true;
  return room.participants.some((p) => p.role === 'caller' && p.admitted === true && p.verified);
}

/** Whether the review is open in this room — the one place it is decided (status and `confirm`). */
function reviewIsOpen(room: Room): boolean {
  const multiParty = isMultiParty();
  if (multiParty && room.openRoom) return true;
  const gatheredMultiParty = multiParty && room.participants.length > 2;
  return gatheredMultiParty ? room.starting : room.participants.length >= 2;
}

function broadcastStatus(room: Room): void {
  const multiParty = isMultiParty();
  const openRoom = multiParty && room.openRoom;
  const confirmedCount = room.participants.filter((p) => p.verified && p.confirmed).length;
  // Open room: values are revealed among the ≥2 confirmed participants; a mid-verify
  // late-joiner doesn't un-reveal the others (per-peer gate below). Otherwise: reveal
  // only once ALL present have confirmed.
  const revealed = hasAdmittedHost(room)
    && (openRoom ? confirmedCount >= 2 : (room.participants.length >= 2 && room.participants.every((p) => p.verified && p.confirmed)));
  // When the review panel opens on the client. Open room: per-person (as soon as verified).
  // Gathered multi-party (>2 present): once the host started. Otherwise (1:1, or a
  // multi-party-capable room that so far only has host+1 guest): once 2 are present —
  // waiting for an explicit "start" would just be friction for the common 1:1 case.
  const reviewOpen = reviewIsOpen(room);
  // Values flow only between people who have BOTH verified and confirmed. Checking the
  // SUBJECT alone is not enough: in an open room, anyone who had merely joined would receive the
  // names and claims of everyone already confirmed — reciprocity, the one thing the review screen
  // promises ("the contents only become visible once both agree"), would not hold.
  //
  // Both terms are needed and they are not the same: the SUBJECT gate stops us handing out the
  // data of someone who has not agreed to share it, the RECIPIENT gate stops us handing data to
  // someone who has not agreed to the exchange at all.
  //
  // For 1:1 and gathered multi-party rooms the extra terms are redundant — there `revealed` already requires
  // every participant present to be verified and confirmed, so both terms are always true.
  const showValues = (recipient: Participant, subject: Participant) =>
    revealed
    && (!openRoom || (recipient.verified && recipient.confirmed))
    && (!openRoom || (subject.verified && subject.confirmed));
  // `verified` also holds for someone who had nothing to present (anonymous, or no verifier at
  // all). `presented` says whether a wallet actually vouched for them — what a tick in the
  // interface may claim. Without it an anonymous call read „Verifizierter Anruf".
  const presented = (x: Participant) =>
    x.verified && requiresWalletPresentation(x.role === 'callee' ? room.requestedAttrs : room.disclosedAttrs);
  for (const p of room.participants) {
    const peers = ext.roomStore.peersOf(room, p).map((peer) => ({
      peerId: peer.peerId,
      role: peer.role,
      verified: peer.verified,
      presented: presented(peer),
      confirmed: peer.confirmed,
      // Channel binding. The fingerprint is no secret — it is in the SDP anyway — but the
      // client needs it FROM THE SERVER in order to hold it against the remote description it
      // actually received. Only sent along when the binding is in fact evidenced.
      channelBound: peer.channelBound === true,
      dtlsFingerprint: peer.channelBound ? peer.dtlsFingerprint : undefined,
      name: showValues(p, peer) ? fullName(peer) : undefined,
      claims: showValues(p, peer) ? peer.claims : undefined,
      // In-call catalog credentials the peer presented TO ME (requester-only values;
      // driven from status so a reconnect/resume re-renders the badges).
      credentials: showValues(p, peer)
        ? peer.presentedCredentials?.filter((c) => c.forPeerId === p.peerId)
        : undefined,
    }));
    send(p.ws, {
      type: 'status',
      mode: room.mode,
      requestedAttrs: room.requestedAttrs,
      disclosedAttrs: room.disclosedAttrs,
      configPinned: room.configPinned === true,
      revealed,
      multiParty,
      openRoom,
      // Open room only: no seat left for one more person. The host's invitation card goes away
      // then — a link it offered would only end in "room full".
      roomFull: openRoom && !hasFreeSeat(room, maxParticipants()),
      starting: room.starting,
      reviewOpen,
      self: {
        peerId: p.peerId, role: p.role, verified: p.verified, presented: presented(p), confirmed: p.confirmed,
        // Signed in on a gated instance (./host-session); always true where there is no host list.
        admitted: !hostGateActive() || p.admitted === true,
        channelBound: p.channelBound === true,
        name: showValues(p, p) ? fullName(p) : undefined, claims: showValues(p, p) ? p.claims : undefined,
        // What I shared in-call (labels only — I know my own values).
        sharedCredentials: p.presentedCredentials?.map((c) => ({ credentialId: c.credentialId, label: c.label, at: c.at })),
      },
      peers,
    });
  }
  callAudio.sync(room);
}

// The gate: connect only once ALL present participants (≥2) have presented whatever
// they must (verified) AND accepted the pre-connect review (confirmed). Locks the room
// (no late-join, v1 — see src/rooms.ts + maxParticipants() in src/server.ts) and tells everyone which mesh links to open.
// Glare avoidance: of each pair, the LOWER peerId creates the offer.
function maybeConnect(room: Room): void {
  if (!hasAdmittedHost(room)) return;
  if (room.mode === 'inperson') return maybeFinishInPerson(room);
  if (isMultiParty() && room.openRoom) return maybeConnectOpen(room);
  if (room.participants.length < 2) return;
  // A genuinely gathered multi-party room (>2 present) waits for the host to press
  // start; 1:1 — and a multi-party-capable room that so far only has host+1 guest —
  // connects automatically, matching reviewOpen in broadcastStatus above.
  if (isMultiParty() && room.participants.length > 2 && !room.starting) return;
  if (!room.participants.every((p) => p.verified && p.confirmed)) return;
  room.locked = true;
  for (const p of room.participants) {
    for (const peer of ext.roomStore.peersOf(room, p)) linkPair(room, p, peer);
    const peers = ext.roomStore.peersOf(room, p).map((peer) => ({
      peerId: peer.peerId,
      name: fullName(peer),
      role: peer.role,
      initiator: p.peerId < peer.peerId, // I open the offer to peers with a higher id
      // Inside its grace window: a page that (re)joins now learns it here, it missed `peer-away`.
      away: peer.graceTimer !== undefined,
    }));
    send(p.ws, { type: 'ready', mode: room.mode, peers, ...afterCallField(room, p) });
    callAudio.resend(room, p);
    sendStatuses(p);
  }
  callAudio.sync(room);
  callStarted(room);
  if (!readyFired.has(room)) {
    readyFired.add(room);
    firePlugins((p) => p.onReady?.({ roomId: room.id, mode: room.mode }));
  }
}

// In person: the same gate as a call (everyone verified and agreed), then the room is locked and
// everyone is told it is done — with `ready`, so a reconnecting page lands on the result again.
// No pair is linked: there is nothing to connect, so no signaling is relayed (isLinked), and it is
// not a call, so it adds nothing to the call minutes (./usage). The values themselves reach the
// pages through broadcastStatus, which reveals them once everyone agreed — as in a call.
function maybeFinishInPerson(room: Room): void {
  if (room.participants.length < 2) return;
  if (isMultiParty() && room.participants.length > 2 && !room.starting) return;
  if (!room.participants.every((p) => p.verified && p.confirmed)) return;
  room.locked = true;
  for (const p of room.participants) {
    const peers = ext.roomStore.peersOf(room, p).map((peer) => ({ peerId: peer.peerId, name: fullName(peer), role: peer.role }));
    send(p.ws, { type: 'ready', mode: room.mode, peers, ...afterCallField(room, p) });
  }
  if (!readyFired.has(room)) {
    readyFired.add(room);
    firePlugins((p) => p.onReady?.({ roomId: room.id, mode: room.mode }));
  }
}

// Open room: connect the confirmed participants pairwise as soon as ≥2 exist; never lock,
// so late-joiners can verify+confirm and get meshed in. Re-run on each verify/confirm/join
// — already-connected pairs are a no-op on the client; new pairs form. Every guest shares
// the SAME attributes, so a late-joiner adds no new consent surface for the others.
function maybeConnectOpen(room: Room): void {
  const active = room.participants.filter((p) => p.verified && p.confirmed);
  if (active.length < 2) return;
  for (const p of active) {
    for (const peer of active) if (peer !== p) linkPair(room, p, peer);
    const peers = active.filter((x) => x !== p).map((peer) => ({
      peerId: peer.peerId,
      name: fullName(peer),
      role: peer.role,
      initiator: p.peerId < peer.peerId,
    }));
    send(p.ws, { type: 'ready', mode: room.mode, peers, ...afterCallField(room, p) });
    callAudio.resend(room, p);
    sendStatuses(p);
  }
  callAudio.sync(room);
  callStarted(room);
  if (!readyFired.has(room)) {
    readyFired.add(room);
    firePlugins((p) => p.onReady?.({ roomId: room.id, mode: room.mode }));
  }
}

/** The host asks a guest for a further catalog credential (./credential-requests) — from the
 *  wire message and, since 2026-11-02, from the "Aktionen" menu (a module's credential action). */
function requestCredential(ws: WebSocket, msg: any): void {
    if (!enabledFeatures().has('in-call-credentials')) return; // hard edition gate
    const hit = ext.roomStore.findByWs(ws);
    if (!hit || hit.participant.role !== 'caller') return; // v1: host-only
    const { room, participant: requester } = hit;
    const target = typeof msg.to === 'string' ? ext.roomStore.findByPeerId(room, msg.to) : undefined;
    if (!target || target === requester) return;
    // Mid-call only: both ends of this pair have passed the gate + review.
    if (!(requester.verified && requester.confirmed && target.verified && target.confirmed)) return;
    const credential = catalogEntry(String(msg.credentialId || ''));
    if (!credential) {
      send(ws, { type: 'credential-error', message: 'unknown credential' });
      return;
    }
    if (hasPending(target, credential.id)) {
      send(ws, { type: 'credential-error', message: 'request already pending', credentialId: credential.id, to: target.peerId });
      return;
    }
    const r = createRequest(room, requester, target, credential, CREDENTIAL_REQUEST_TTL_MS, (expired) => {
      credentialAudit(expired, 'credential-expired', []);
      send(expired.requester.ws, { type: 'credential-expired', requestId: expired.requestId, from: expired.target.peerId, label: expired.credential.label });
      send(expired.target.ws, { type: 'credential-expired', requestId: expired.requestId, label: expired.credential.label });
    });
    console.log(`[credential] host requests ${credential.id} from ${target.role} (${target.clientId.slice(0, 8)}) room=${auditHash('room', room.id)}`);
    credentialAudit(r, 'credential-requested', []);
    send(requester.ws, { type: 'credential-pending', requestId: r.requestId, to: target.peerId, credentialId: credential.id, label: credential.label });
    // The consent prompt: who asks, which credential, EXACTLY which fields — before
    // anything goes near the wallet.
    send(target.ws, {
      type: 'credential-requested', requestId: r.requestId, from: requester.peerId,
      fromName: fullName(requester),
      credential: publicEntry(credential),
    });
    return;
}

// ---- websocket signaling -------------------------------------------------

// Abuse limits per client IP (2026-11-05, audit #3). Every new room creates a session at the
// verifier — without a brake, one script could fill EUDIPLO with them. Generous enough for an
// office behind one address; each is an env variable, 0 = off. An IPv6 client counts by its /64
// (limitKey) — single IPv6 addresses are free to change and would not brake anyone.
const WS_PER_IP = rateLimitFromEnv('EUDI_WS_PER_IP', 30);
const NEW_ROOMS_PER_IP = rateLimitFromEnv('EUDI_NEW_ROOMS_PER_IP', 60); // per 10 minutes
// …and one for the whole instance (2026-11-17): many addresses together — a botnet — get past any
// per-address brake, and every room holds sessions at the verifier, which all instances share.
// Above this many open rooms a NEW room is refused; rooms that exist, and calls in them, go on.
// Needs a room store that can count (the built-in one can); without a count there is no cap.
const MAX_ROOMS = rateLimitFromEnv('EUDI_MAX_ROOMS', 300);
let lastFullWarning = 0;
function roomCapReached(): boolean {
  if (!MAX_ROOMS || !ext.roomStore.activeCount) return false;
  const open = ext.roomStore.activeCount();
  if (open < MAX_ROOMS) return false;
  const now = Date.now();
  if (now - lastFullWarning > 60_000) {
    lastFullWarning = now;
    console.warn(`⚠️  EUDI_MAX_ROOMS reached: ${open} rooms open — new rooms are refused until some close.`);
  }
  return true;
}
const RENEW_AUTH_MS = 10_000;
const wsPerIp = new Map<string, number>();
const newRooms = new Map<string, number[]>();
function newRoomAllowed(ip: string, now = Date.now()): boolean {
  if (!NEW_ROOMS_PER_IP) return true;
  const recent = (newRooms.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= NEW_ROOMS_PER_IP) { newRooms.set(ip, recent); return false; }
  recent.push(now);
  newRooms.set(ip, recent);
  if (newRooms.size > 10_000) newRooms.delete(newRooms.keys().next().value as string);
  return true;
}

wss.on('connection', (ws, request) => {
  // First, before any return: an 'error' nobody listens to ends the process. The library closes
  // the connection itself after one, and 'close' cleans up below.
  ws.on('error', (e) => console.warn('websocket:', (e as NodeJS.ErrnoException).code || e.message));
  const ip = limitKey(clientIp(request as any));
  const open = (wsPerIp.get(ip) ?? 0) + 1;
  if (WS_PER_IP && open > WS_PER_IP) {
    ws.close(1013, 'too many connections');
    return;
  }
  wsPerIp.set(ip, open);
  ws.on('close', () => {
    const n = (wsPerIp.get(ip) ?? 1) - 1;
    if (n > 0) wsPerIp.set(ip, n); else wsPerIp.delete(ip);
  });
  const origin = publicOriginFrom(request);
  if (request.headers.origin && APP_ORIGINS.includes(request.headers.origin)) appSockets.add(ws);

  // Freshly connected counts as alive; every pong confirms it again (see HEARTBEAT_MS).
  wsAlive.add(ws);
  ws.on('pong', () => wsAlive.add(ws));

  // Per-connection token bucket: refill 20/s up to 40 → smooths bursts (a normal
  // session sends a handful of messages) but throttles a flood of join/offer/ice.
  let tokens = 40;
  const refill = setInterval(() => { tokens = Math.min(40, tokens + 20); }, 1000);
  ws.on('close', () => clearInterval(refill));
  /** The same for binary frames, which come ten a second while a function hears the call. */
  const FRAMES_PER_S = 50, MAX_FRAMES = 200;
  let frames = MAX_FRAMES, framesAt = Date.now();

  const onMessage = async (raw: RawData) => {
    if (tokens <= 0) return; // over budget → silently drop
    tokens--;
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    // Only an object with a string `type` is a message — `null`, numbers, strings and arrays are not.
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return;

    if (msg.type === 'join') {
      const roomId = String(msg.roomId || '');
      const isNewRoom = !!roomId && !!ext.roomStore.has && !ext.roomStore.has(roomId);
      if (isNewRoom && roomCapReached()) {
        send(ws, { type: 'error', message: 'too many open rooms on this server — try again in a few minutes' });
        return;
      }
      if (isNewRoom && !newRoomAllowed(ip)) {
        send(ws, { type: 'error', message: 'too many new rooms from this address — try again in a few minutes' });
        return;
      }
      const arrival = msg.arrival === 'creator' || msg.arrival === 'invited' ? msg.arrival : undefined;
      await handleJoin(ws, String(msg.roomId || ''), String(msg.clientId || ''), msg.wantAuth === true, origin, msg.dtlsFingerprint, msg.inv, arrival, msg.modes, msg.protocol, msg.hostSession, msg.callAudio === true);
      return;
    }

    // Host (caller) configures the exchange: mode + what to request + what to share.
    // Locked once a guest joins. Changing the host's disclosure re-issues its offer.
    if (msg.type === 'set-config') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.role !== 'caller') return;
      const { room, participant: host } = hit;
      if (room.participants.some((p) => p.role === 'callee')) return; // locked
      // On a gated instance only a host who met the gate arranges the room (see hasAdmittedHost):
      // signed in, by wallet or by the tab's sign-in. The identity for the call comes after.
      if (hostGateActive() && !host.admitted) return;
      // Scheduled call: the arrangement is in the invitation the guest agreed to — not even
      // the host can shift it any more (see ./invite-token). The client therefore renders the
      // setup read-only (configPinned in the status).
      if (room.configPinned) return;
      // Without a verifier there is nothing to request or disclose — not even a derived
      // attribute, since pseudonym_id is derived FROM the PID. Refused outright rather than
      // narrowed: a client that asks for attributes here has misread the instance, and should
      // hear so instead of believing its request went through.
      const asks = (v: unknown) => Array.isArray(v) && v.length > 0;
      if (VERIFIER_OFF && (asks(msg.requestedAttrs) || asks(msg.disclosedAttrs))) {
        send(ws, { type: 'error', code: 'verifier-disabled', message: 'this instance runs without a verifier — calls are anonymous' });
        return;
      }
      // Policy gate BEFORE anything is applied, so a violation can never leave the room
      // config half-updated. Both directions go through it together: in strict mode a
      // violation in either one rejects the whole change; in transitional mode both are
      // narrowed and audited, and the corrected config is broadcast below — so even an old
      // client ends up in a state the server actually holds.
      let nextRequest: SemanticAttr[];
      let nextDisclose: SemanticAttr[];
      try {
        nextRequest = applyPolicy(msg.requestedAttrs, room.id, host).attrs;
        nextDisclose = applyPolicy(msg.disclosedAttrs, room.id, host).attrs;
      } catch (e) {
        if (e instanceof PolicyViolationError) {
          auditPolicyViolation(room.id, host, [], e.rejected, 'rejected');
          send(ws, { type: 'error', code: e.code, message: e.message, rejected: e.rejected });
          return; // config unchanged — the client keeps the last accepted state
        }
        throw e;
      }
      // "Vor Ort" is a check and nothing else: with neither side showing anything, nobody is
      // checked and the result would read "Ausweis geprüft" over nothing. Refused, not narrowed —
      // the page keeps its last accepted state (see the client's syncInPersonMinimum, which never
      // sends this). Not on an instance without a verifier, where both sides are anonymous by force.
      const nextMode = isMode(msg.mode) ? msg.mode : room.mode;
      if (nextMode === 'inperson' && !VERIFIER_OFF
        && !requiresWalletPresentation(nextRequest) && !requiresWalletPresentation(nextDisclose)) {
        send(ws, { type: 'error', code: 'inperson-needs-data', message: '"Vor Ort" checks at least one attribute' });
        return;
      }
      if (isMode(msg.mode)) room.mode = msg.mode;
      room.openRoom = isMultiParty() && msg.openRoom === true; // late-join multi-guest room
      room.requestedAttrs = nextRequest;
      // What the host shows in the call is their choice, anonymous included: on an instance with a
      // host list they are signed in already (`admitted`, checked above), and the list was met
      // there. Before the sign-in was its own step, both names were forced here, because the
      // call's presentation was also the one compared with the list.
      const newDisclose = nextDisclose;
      const changed = JSON.stringify(newDisclose) !== JSON.stringify(room.disclosedAttrs);
      room.disclosedAttrs = newDisclose;
      if (changed) {
        // Nothing to present = anonymous, OR only derived attributes (pseudonym_id needs
        // no wallet ceremony — see requiresWalletPresentation in ./wrp-policy).
        dropPresentation(host);
        host.verified = !requiresWalletPresentation(newDisclose);
        if (requiresWalletPresentation(newDisclose)) {
          try {
            if (!(await ensureAuthOffer(host, newDisclose, origin, room.id))) return;
            send(host.ws, { type: 'auth', uri: host.offer!.uri, crossDeviceUri: host.offer!.crossDeviceUri });
          } catch (e: any) {
            console.error('[eudiplo] host disclosure offer failed:', e?.body || e?.message || e);
            send(host.ws, { type: 'error', message: 'EUDIPLO offer failed' });
          }
        }
      }
      broadcastStatus(room);
      maybeConnect(room);
      return;
    }

    // Pre-connect review: each side accepts or declines.
    // This is the consent record for the symmetric double-opt-in — audited (types only)
    // because "the user agreed" is the legal basis for the exchange that follows, and it
    // must be evidenced.
    // "Renew code" — the case the server cannot detect: the wallet consumed the offer,
    // EUDIPLO rejects it, and the server is not told. Without this path the only remedy
    // would be reloading the page.
    // The wallet modal is open: tell the participant when their wallet has fetched the request,
    // so the modal can switch to "Weiter in der d-you Wallet" (see watchWalletFetch).
    if (msg.type === 'auth-watch') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.verified) return;
      watchWalletFetch(hit.room, hit.participant, origin);
      return;
    }
    if (msg.type === 'renew-auth') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.verified) return;
      // One new wallet offer per 10 s at most — each is a session at the verifier.
      const now = Date.now();
      if (hit.participant.renewedAt && now - hit.participant.renewedAt < RENEW_AUTH_MS) {
        // Answer with the offer made moments ago rather than nothing: the page disables its
        // button until an 'auth' arrives, and silence would leave it stuck.
        const o = hit.participant.offer;
        if (o) send(ws, { type: 'auth', uri: o.uri, crossDeviceUri: o.crossDeviceUri });
        return;
      }
      hit.participant.renewedAt = now;
      void reissueAuthOffer(hit.participant, hit.room, origin);
      return;
    }
    if (msg.type === 'confirm') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit) return;
      // An agreement is to the people on the review screen: only once verified, and only while
      // the review is open — not in advance, alone in the room (audit #10, 2026-11-05).
      if (!hit.participant.verified || !reviewIsOpen(hit.room)) return;
      hit.participant.confirmed = true;
      recordAudit({
        event: 'consent-granted', status: 'success',
        roomId: hit.room.id, clientId: hit.participant.clientId, role: hit.participant.role,
        attrs: attrsFor(hit.room, hit.participant),
      });
      broadcastStatus(hit.room);
      maybeConnect(hit.room);
      return;
    }
    // Host starts a multi-party call: lock the room (no more joins) and open the review.
    if (msg.type === 'start-call') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.role !== 'caller') return;
      const { room } = hit;
      if (!isMultiParty() || room.starting) return;
      if (room.participants.length < 2) return;         // nobody to call yet
      if (!room.participants.every((p) => p.verified)) return; // wait until everyone present is verified
      room.starting = true;
      room.locked = true;
      broadcastStatus(room);
      maybeConnect(room);
      return;
    }

    if (msg.type === 'decline') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit) return;
      const { room, participant } = hit;
      recordAudit({
        event: 'consent-declined', status: 'rejected',
        roomId: room.id, clientId: participant.clientId, role: participant.role,
        attrs: attrsFor(room, participant),
      });
      // Open room: one person does not take part, the others go on. Anyone holding the link gets
      // a seat there without having shown anything; their refusal must not end the call for all.
      if (goesOnWithout(room)) { hangUp(room, participant, 'decline'); return; }
      // Otherwise the refusal ends the exchange for everybody. The agreements given before it are
      // void: whoever refused could otherwise agree later and receive what the other page has just
      // said was not shared.
      for (const p of room.participants) { p.confirmed = false; endRunsOf(p); }
      for (const peer of ext.roomStore.peersOf(room, participant)) send(peer.ws, { type: 'declined' });
      callAudio.sync(room);
      firePlugins((p) => p.onHangup?.({ roomId: room.id, role: participant.role, clientId: participant.clientId, reason: 'decline', endedAt: Date.now() }));
      return;
    }

    // ---- Pairing a phone to sign for a browser participant (Pro, qes-device) ---------
    // See ./device-pairing. The browser (owner) asks for a one-time token and shows it as a QR
    // code; the phone presents it; afterwards this server only relays their WebRTC signalling —
    // the document goes peer to peer and never passes through here.
    if (msg.type === 'pair-create') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId.slice(0, 64) : '';
      const hit = ext.roomStore.findByWs(ws);
      if (!enabledFeatures().has('qes-device') || !ext.certificateIssuer) return send(ws, { type: 'pair-error', reqId, message: 'unavailable' });
      if (!hit || !hit.participant.verified) return send(ws, { type: 'pair-error', reqId, message: 'not verified' });
      const owner = hit.participant;
      const pairing = createPairing(owner, () => send(owner.ws, { type: 'pair-closed', reason: 'expired' }));
      // The link's origin comes from THIS request (like the wallet's webhook), not from
      // PUBLIC_URL: that constant falls back to localhost when the variable is unset, which is
      // common behind a reverse proxy — the phone's camera would then open localhost:3000.
      send(ws, { type: 'pair-created', reqId, token: pairing.token, url: `${origin}/?pair=${pairing.token}` });
      return;
    }
    if (msg.type === 'pair-join') {
      // A phone, not a participant: it must not be in a room over this connection.
      if (ext.roomStore.findByWs(ws) || pairingOfPhone(ws)) return;
      const token = typeof msg.token === 'string' ? msg.token.slice(0, 128) : '';
      const pairing = token ? joinPairing(token, ws, (p) => {
        send(p.owner.ws, { type: 'pair-closed', reason: 'expired' });
        if (p.phone) send(p.phone, { type: 'pair-closed', reason: 'expired' });
      }) : undefined;
      if (!pairing) return send(ws, { type: 'pair-error', message: 'invalid or used token' });
      send(ws, { type: 'pair-joined', name: fullName(pairing.owner) });
      send(pairing.owner.ws, { type: 'pair-phone-joined' });
      return;
    }
    if (msg.type === 'pair-signal' || msg.type === 'pair-close') {
      const asPhone = pairingOfPhone(ws);
      const hit = asPhone ? undefined : ext.roomStore.findByWs(ws);
      const pairing = asPhone || (hit && pairingOfOwner(hit.participant));
      if (!pairing || !pairing.phone) return;
      const other = asPhone ? pairing.owner.ws : pairing.phone;
      if (msg.type === 'pair-close') {
        endPairing(pairing);
        send(other, { type: 'pair-closed', reason: 'ended' });
        return;
      }
      // Opaque to the server: SDP and ICE candidates. Bounded, because relaying is all it does.
      const data = msg.data;
      if (JSON.stringify(data ?? null).length > 65_536) return;
      send(other, { type: 'pair-signal', data });
      return;
    }

    // ---- Certificate for a device-held signing key (Pro, qes-device) ----------------
    // The device generated its key in the secure element and sends a CSR signed with it. The
    // server decides WHO may ask: only a participant verified in THIS call, over their own signalling
    // connection. The names come from their PID as the verifier reported it, never from the
    // CSR. See CertificateIssuer in ./core/ports.
    if (msg.type === 'device-cert-request') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId.slice(0, 64) : '';
      const fail = (message: string) => send(ws, { type: 'device-cert-error', reqId, message });
      if (!enabledFeatures().has('qes-device') || !ext.certificateIssuer) return fail('unavailable');
      // Either the participant's own device (the app, in the call) or a phone paired to them
      // (./device-pairing) — then the phone signs FOR the owner, and only while the owner is
      // still in the call.
      const pairing = pairingOfPhone(ws);
      const participant = pairing
        ? (ext.roomStore.findBySession(pairing.owner.sessionId) ? pairing.owner : undefined)
        : ext.roomStore.findByWs(ws)?.participant;
      if (!participant || !participant.verified) return fail('not verified');
      if (!participant.givenName && !participant.familyName) return fail('no name presented');
      // A P-256 CSR is a few hundred bytes; anything far larger is not one.
      const csrB64 = typeof msg.csr === 'string' && msg.csr.length <= 8192 ? msg.csr : '';
      if (!csrB64) return fail('bad request');
      try {
        const issued = await ext.certificateIssuer.issue({
          csrDer: new Uint8Array(Buffer.from(csrB64, 'base64')),
          subject: { givenName: participant.givenName || '', familyName: participant.familyName || '' },
        });
        send(ws, { type: 'device-cert', reqId, chain: issued.certificateChain });
      } catch (e: any) {
        console.warn(`[qes-device] certificate refused: ${e?.message || e}`);
        fail('refused');
      }
      return;
    }

    // ---- In-call credential requests (Pro, server-enforced) -------------------
    // Host asks a participant for a further catalog credential
    // DURING the call. See src/credential-requests.ts for the state machine.
    if (msg.type === 'credential-request') { requestCredential(ws, msg); return; }

    // Target consents → create the EUDIPLO offer and hand back the wallet link/QR.
    if (msg.type === 'credential-accept') {
      const r = requestById(String(msg.requestId || ''));
      const hit = ext.roomStore.findByWs(ws);
      if (!r || !hit || hit.participant !== r.target || r.status !== 'pending') return;
      r.status = 'accepted';
      try {
        if (!r.offer && !(await ensureCredentialOffer(r, origin, hit.room.id))) return;
        send(r.target.ws, { type: 'credential-auth', requestId: r.requestId, label: r.credential.label, uri: r.offer!.uri, crossDeviceUri: r.offer!.crossDeviceUri });
      } catch (e: any) {
        console.error('[eudiplo] in-call credential offer failed:', e?.body || e?.message || e);
        finishRequest(r, 'failed');
        credentialAudit(r, 'credential-failed', []);
        send(r.target.ws, { type: 'credential-failed', requestId: r.requestId, label: r.credential.label });
        send(r.requester.ws, { type: 'credential-failed', requestId: r.requestId, from: r.target.peerId, label: r.credential.label });
      }
      return;
    }

    if (msg.type === 'credential-decline') {
      const r = requestById(String(msg.requestId || ''));
      const hit = ext.roomStore.findByWs(ws);
      if (!r || !hit || hit.participant !== r.target) return;
      finishRequest(r, 'declined');
      credentialAudit(r, 'credential-declined', []);
      send(r.requester.ws, { type: 'credential-declined', requestId: r.requestId, from: r.target.peerId, label: r.credential.label });
      return;
    }

    // Requester withdraws an open request → the target's prompt closes.
    if (msg.type === 'credential-cancel') {
      const r = requestById(String(msg.requestId || ''));
      const hit = ext.roomStore.findByWs(ws);
      if (!r || !hit || hit.participant !== r.requester) return;
      finishRequest(r, 'cancelled');
      credentialAudit(r, 'credential-cancelled', []);
      send(r.target.ws, { type: 'credential-cancelled', requestId: r.requestId, label: r.credential.label });
      return;
    }

    // ---- Actions in a call (./call-actions): a module's form or signature with a guest ----
    if (msg.type === 'actions-list') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.role !== 'caller' || !hit.participant.verified) return;
      const items = [];
      for (const { mod, action } of callActions()) {
        let choices: Array<{ id: string; label: string }> = [];
        try { choices = (await action.choices()).map((c) => ({ id: String(c.id), label: String(c.label) })); }
        catch (e: any) { console.warn(`[aktion] ${mod.id}/${action.id}: choices failed: ${e?.message || e}`); }
        if (choices.length) items.push({ module: mod.id, action: action.id, label: action.label, choices });
      }
      send(ws, { type: 'actions', items });
      return;
    }
    if (msg.type === 'action-start') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit || hit.participant.role !== 'caller') return;
      const { room, participant: host } = hit;
      const guest = typeof msg.to === 'string' ? ext.roomStore.findByPeerId(room, msg.to) : undefined;
      // Mid-call only, like an in-call credential request: both have passed the gate and the review.
      if (!guest || guest === host || !(host.verified && host.confirmed && guest.verified && guest.confirmed)) return;
      const found = callActions().find((x) => x.mod.id === msg.module && x.action.id === msg.action);
      if (!found) { send(ws, { type: 'action-error', message: 'unknown action' }); return; }
      // A credential action is the in-call credential request: the core's own consent, wallet
      // request and result for the host — the choice is a catalog credential id.
      if (found.action.credential) { requestCredential(ws, { to: msg.to, credentialId: msg.choice }); return; }
      let choice;
      try { choice = (await found.action.choices()).find((c) => String(c.id) === String(msg.choice)); } catch { /* below */ }
      if (!choice) { send(ws, { type: 'action-error', message: 'unknown choice' }); return; }
      // What the module may take from the call: what the choice needs AND the guest presented.
      const presented = new Set(Object.keys(guest.claims ?? {}));
      const attrs = (choice.attrs ?? []).map(String).filter((a) => presented.has(a) && a !== 'pseudonym_id');
      const r = createRun({
        module: found.mod.id, action: found.action.id, choice: String(choice.id), label: found.action.label,
        title: String(choice.label).slice(0, 120), attrs, path: found.action.path(String(choice.id)), room, host, guest,
      });
      if (!r) { send(ws, { type: 'action-error', message: 'too many open actions' }); return; }
      console.log(`[aktion] ${r.module}/${r.action} requested room=${auditHash('room', room.id)} attrs=[${attrs.join(',')}]`);
      send(ws, { type: 'action-pending', runId: r.id, to: guest.peerId, title: r.title, label: r.label });
      send(guest.ws, { type: 'action-requested', runId: r.id, from: host.peerId, fromName: fullName(host), label: r.label, title: r.title, attrs });
      return;
    }
    if (msg.type === 'action-accept' || msg.type === 'action-decline' || msg.type === 'action-close') {
      const r = runById(msg.runId);
      const hit = ext.roomStore.findByWs(ws);
      if (!r || !hit || hit.participant !== r.guest) return;
      if (msg.type === 'action-accept') {
        if (r.state !== 'requested') return;
        r.state = 'open';
        send(ws, { type: 'action-open', runId: r.id, title: r.title, path: panelPath(r) });
        send(r.host.ws, { type: 'action-accepted', runId: r.id, from: r.guest.peerId, title: r.title });
        return;
      }
      endRun(r);
      send(r.host.ws, { type: msg.type === 'action-decline' ? 'action-declined' : 'action-aborted', runId: r.id, from: r.guest.peerId, title: r.title });
      return;
    }
    if (msg.type === 'action-cancel') {
      const r = runById(msg.runId);
      const hit = ext.roomStore.findByWs(ws);
      if (!r || !hit || hit.participant !== r.host) return;
      endRun(r);
      send(r.guest.ws, { type: 'action-cancelled', runId: r.id, title: r.title });
      return;
    }

    // A function that hears the call: starting it, agreeing, ending it (./call-audio).
    if (msg.type.startsWith('audio-')) {
      const hit = ext.roomStore.findByWs(ws);
      if (hit) callAudio.message(hit.room, hit.participant, msg);
      return;
    }

    // Relay SDP/ICE to the ADDRESSED peer (`to` = peerId); the reply carries `from` so
    // the receiver knows which mesh link it belongs to. The server never inspects SDP.
    if (msg.type === 'offer' || msg.type === 'answer' || msg.type === 'ice') {
      // Shape guard: signaling payloads are objects. (Frame size is already bounded
      // by the WS maxPayload.)
      if (typeof msg.data !== 'object' || msg.data === null) return;
      const hit = ext.roomStore.findByWs(ws);
      if (!hit) return;
      // Channel binding, server-side half: is the sender really establishing the connection
      // with the certificate they had attested? A client switching to a different key after
      // verification would otherwise have bypassed the binding. The counter-check on the
      // client side (see public/app.js) catches the opposite case — a server lying here.
      if ((msg.type === 'offer' || msg.type === 'answer') && hit.participant.channelBound) {
        if (!hit.participant.dtlsFingerprint || !sdpMatchesBinding((msg.data as any).sdp, hit.participant.dtlsFingerprint)) {
          console.warn(`[channel-binding] SDP fingerprint differs from the bound identity (${hit.participant.role}) — rejected`);
          recordAudit({
            event: 'verification-failed', roomId: hit.room.id, clientId: hit.participant.clientId,
            role: hit.participant.role, status: 'rejected', rejected: ['channel-binding#fingerprint-mismatch'],
          });
          send(ws, { type: 'error', message: 'channel binding mismatch' });
          return;
        }
      }
      const target = typeof msg.to === 'string'
        ? ext.roomStore.findByPeerId(hit.room, msg.to)
        : ext.roomStore.peerOf(hit.room, hit.participant); // 1:1 fallback (no `to`)
      if (!target || target === hit.participant) return;
      // The gate, server side (2026-11-05, audit #6): only between a pair this server told to
      // connect, and only while both still stand behind it. Our page never signals before
      // 'ready'; a client of someone's own making that does gets nothing through — not even an
      // ICE candidate, which would hand over network addresses before anyone agreed.
      const a = hit.participant;
      if (!isLinked(hit.room, a, target) || !(a.verified && a.confirmed && target.verified && target.confirmed)) return;
      send(target.ws, { type: msg.type, from: a.peerId, data: msg.data });
      return;
    }

    // Hangup: I leave the call — tell every peer; each remaining pair keeps talking.
    //
    // Then actually REMOVE me from the room. `hangup` is an explicit, deliberate end —
    // unlike a WebSocket close, which keeps the participant alive for GRACE_MS so a phone
    // returning from the wallet app can resume (see the 'close' handler below). Conflating
    // the two would leave a hung-up participant in the room as verified+confirmed, so re-opening
    // the room URL would resume that ghost, get `ready` again and render a permanent
    // "connecting" call against a peer whose PeerConnection was long gone.
    // With the slot freed, re-opening a finished room either says "room full" (it stays
    // locked) or, once empty, hands out a fresh room. The resume path is unaffected.
    if (msg.type === 'hangup') {
      const hit = ext.roomStore.findByWs(ws);
      if (!hit) return;
      hangUp(hit.room, hit.participant, 'hangup');
    }
  };
  // Never let one message take the process down: an async handler that throws is an unhandled
  // rejection, and Node ends the process on it — every call on the instance with it. Until
  // 2026-11-05 a single frame `null` did exactly that (msg.type on null).
  ws.on('message', (raw, isBinary) => {
    // The only binary frames there are: a page's own microphone, while everybody agreed that a
    // function hears the call. Its budget is in bytes (./call-audio); here only their number is
    // limited (a page sends ten a second), before anything is looked up for one.
    if (isBinary) {
      const at = Date.now();
      frames = Math.min(MAX_FRAMES, frames + ((at - framesAt) / 1000) * FRAMES_PER_S);
      framesAt = at;
      if (frames < 1) return;
      frames--;
      const hit = Buffer.isBuffer(raw) ? ext.roomStore.findByWs(ws) : undefined;
      if (hit) callAudio.accept(hit.room, hit.participant, raw as Buffer);
      return;
    }
    onMessage(raw).catch((e) => console.error('[ws] message handler failed:', e instanceof Error ? e.message : e));
  });

  ws.on('close', () => {
    // A paired phone that goes away ends its pairing; the browser learns it at once, rather than
    // waiting for a signature that will not come.
    const asPhone = pairingOfPhone(ws);
    if (asPhone) {
      endPairing(asPhone);
      send(asPhone.owner.ws, { type: 'pair-closed', reason: 'phone-left' });
    }
    const hit = ext.roomStore.findByWs(ws);
    if (!hit) return;
    const { room, participant } = hit;
    // Don't drop the participant right away: a reconnect (e.g. a phone returning
    // from the wallet app) should resume the same session. Only after the grace
    // period without a reconnect do we free the slot and tell the peer.
    if (participant.graceTimer) clearTimeout(participant.graceTimer);
    const grace = isPlannedRoomId(room.id) ? PLANNED_GRACE_MS : GRACE_MS;
    // If they do not come back, the call ended NOW, not when the grace runs out (./usage).
    const closedAt = Date.now();
    participant.graceTimer = setTimeout(() => {
      leaveRoom(room, participant, closedAt);
      console.log(`[room] removed ${participant.role} (${participant.clientId.slice(0, 8)}) after grace`);
    }, grace);
    console.log(`[room] ${participant.role} (${participant.clientId.slice(0, 8)}) disconnected — ${grace / 1000}s grace`);
    // Tell the others now, not when the grace runs out. Until 2026-11-20 they learned nothing
    // before `peer-left`: a far side that dropped right after both agreed left the other looking
    // at "connecting …" for the whole window. The page decides what to show — a running direct
    // connection does not need the server and carries on.
    for (const peer of ext.roomStore.peersOf(room, participant)) send(peer.ws, { type: 'peer-away', from: participant.peerId });
  });
});

/** Take a participant out of the room for good: their open credential requests, their verifier
 *  session and their runs end with them, and everyone still there is told. */
/**
 * What a seat holds in the name of the person on it, beyond the identity itself: open in-call
 * credential requests, action runs (their panel token redeems that person's claims) and a paired
 * phone (it may request a certificate in that person's verified name). It ends when the person
 * leaves — and when an invitation hands the seat to someone else, because the Participant object
 * stays and all of these are keyed by it (security audit 2026-11-11).
 */
function endSeatAuthority(participant: Participant): void {
  for (const r of openRequestsInvolving(participant)) {
    finishRequest(r, 'expired');
    credentialAudit(r, 'credential-expired', []);
    const other = r.requester === participant ? r.target : r.requester;
    send(other.ws, { type: 'credential-expired', requestId: r.requestId, from: participant.peerId, label: r.credential.label });
  }
  endRunsOf(participant);
  const pairing = pairingOfOwner(participant);
  if (pairing) {
    endPairing(pairing);
    if (pairing.phone) send(pairing.phone, { type: 'pair-closed', reason: 'ended' });
  }
}

/** An open room goes on when one person leaves. Not in person: there the two are one check, and no
 *  pair is ever linked (maybeFinishInPerson). */
const goesOnWithout = (room: Room): boolean => isMultiParty() && room.openRoom && room.mode !== 'inperson';

/** A deliberate end: out of the room at once, no grace window (see the `hangup` message). */
function hangUp(room: Room, participant: Participant, reason: 'hangup' | 'decline'): void {
  // In an open room only the people they were connected to: for the others nobody has left a call,
  // and a page without a connection takes the message for the end of its own. That is right when
  // the host goes and no two of the others are connected: nobody is left to wait for.
  const peers = ext.roomStore.peersOf(room, participant);
  const running = peers.some((a) => peers.some((b) => a !== b && isLinked(room, a, b)));
  const everyone = !goesOnWithout(room) || (participant.role === 'caller' && !running);
  for (const peer of peers) {
    if (everyone || isLinked(room, participant, peer)) send(peer.ws, { type: 'hangup', from: participant.peerId });
  }
  firePlugins((p) => p.onHangup?.({ roomId: room.id, role: participant.role, clientId: participant.clientId, reason, endedAt: Date.now() }));
  callLeft(room, participant);
  if (participant.graceTimer) { clearTimeout(participant.graceTimer); participant.graceTimer = undefined; }
  purgeVerifierSession(participant.verifierSessionId, 'left');
  participant.verifierSessionId = undefined;
  endSeatAuthority(participant);
  ext.roomStore.remove(room, participant);
  participantLeft(room, room.participants.length);
  callAudio.sync(room);
  // A group call goes on without them: the others need the new state — who is still there,
  // and that a seat is free again (roomFull), or the host's invitation card stays away. A call
  // for two simply ends with the hangup above.
  if (room.openRoom && room.participants.length) broadcastStatus(room);
}

/** Take back a seat given a moment ago, before anyone was told it was taken: no `peer-left` and
 *  no hangup for the modules — for the others, nobody came. */
function refuseSeat(room: Room, participant: Participant): void {
  if (participant.graceTimer) { clearTimeout(participant.graceTimer); participant.graceTimer = undefined; }
  endSeatAuthority(participant);
  purgeVerifierSession(participant.verifierSessionId, 'left');
  participant.verifierSessionId = undefined;
  ext.roomStore.remove(room, participant);
  participantLeft(room, room.participants.length);
}

const joinsPerSocket = new WeakMap<WebSocket, number>();
const MAX_JOINS_PER_SOCKET = 20;

function leaveRoom(room: Room, participant: Participant, closedAt = Date.now()): void {
  if (participant.graceTimer) { clearTimeout(participant.graceTimer); participant.graceTimer = undefined; }
  endSeatAuthority(participant);
  callLeft(room, participant, closedAt);
  const peers = ext.roomStore.peersOf(room, participant);
  purgeVerifierSession(participant.verifierSessionId, 'left');
  participant.verifierSessionId = undefined;
  ext.roomStore.remove(room, participant);
  participantLeft(room, room.participants.length, closedAt);
  callAudio.sync(room);
  for (const peer of peers) send(peer.ws, { type: 'peer-left', from: participant.peerId });
  if (peers.length) broadcastStatus(room);
  firePlugins((p) => p.onHangup?.({ roomId: room.id, role: participant.role, clientId: participant.clientId, reason: 'left', endedAt: closedAt }));
}

async function handleJoin(ws: WebSocket, roomId: string, clientId: string, wantAuth = false, origin = PUBLIC_URL, dtlsFingerprint?: unknown, inviteTok?: unknown, arrival?: 'creator' | 'invited', modes?: unknown, protocol?: unknown, hostSession?: unknown, canSendAudio = false): Promise<void> {
  if (!roomId) {
    send(ws, { type: 'error', message: 'missing roomId' });
    return;
  }
  // Constrain the client-supplied room id: unguessable-length, URL/log-safe charset.
  // Blocks absurdly long or "speaking" ids (enumeration, log injection, memory abuse).
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) {
    send(ws, { type: 'error', message: 'invalid roomId' });
    return;
  }
  if (!clientId) clientId = randomUUID(); // fallback: no resume, but still works
  // The client id is the only key for resuming a seat, and its first characters go into the log.
  // Same rule as the room id, but without a minimum: our page sends a UUID (security audit
  // 2026-11-11 — it was taken as any string up to the frame limit, line breaks included).
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
    send(ws, { type: 'error', message: 'invalid clientId' });
    return;
  }
  // A paired phone is not a participant (see `pair-join`, which refuses the other order).
  if (pairingOfPhone(ws)) {
    send(ws, { type: 'error', message: 'this connection is a paired phone' });
    return;
  }
  // One socket, one seat. A socket that joins another room gives up the seat it held; otherwise
  // only its first seat would be cleaned up on close and the others would stay for the life of the
  // process — with their verifier sessions (security audit 2026-11-11).
  // Also within one room: a second join under ANOTHER client id would otherwise make a second
  // seat on the same socket. The same client id resumes its seat as before.
  const held = ext.roomStore.findByWs(ws);
  if (held && (held.room.id !== roomId || held.participant.clientId !== clientId)) leaveRoom(held.room, held.participant);
  // Every join may start a verifier session; renew-auth and new rooms are rate-limited, a join
  // on an open socket was not. Our page joins once per socket and reconnects with a new one.
  const joins = (joinsPerSocket.get(ws) ?? 0) + 1;
  joinsPerSocket.set(ws, joins);
  if (joins > MAX_JOINS_PER_SOCKET) {
    send(ws, { type: 'error', message: 'too many joins on this connection' });
    return;
  }

  // Scheduled room: valid invitation required, without exception. Because the marker sits in
  // the room id, the rule applies statelessly and independently of arrival order — a truncated
  // ?room=… without a token can no longer occupy the host seat.
  let invite: InvitePayload | null = null;
  if (isPlannedRoomId(roomId)) {
    const v = verifyInviteForRoom(inviteTok, roomId);
    if (!v.ok) {
      console.log(`[invite] Beitritt abgelehnt room=${auditHash('room', roomId)} grund=${v.reason}`);
      // Both times, named separately: `opensAt` is the `nbf` from the token, while the
      // appointment starts `INVITE_LEAD_S` later. The start is DERIVED, because the payload
      // does not carry it — change the lead time and the display shifts for tokens already
      // issued. That is the price for leaving the token format untouched and all links in
      // circulation unaffected.
      send(ws, {
        type: 'invite-invalid',
        reason: v.reason,
        opensAt: v.opensAt,
        startsAt: v.opensAt !== undefined ? v.opensAt + INVITE_LEAD_S : undefined,
      });
      return;
    }
    // Hold the arrangement against the WRP policy again BEFORE anyone is in the room: the
    // policy may have tightened between issuing and the appointment, and a token must not
    // outlive it. Refusing before the join saves having to roll back.
    try {
      invite = {
        ...v.payload,
        r: applyPolicy(v.payload.r, roomId, undefined).attrs,
        d: applyPolicy(v.payload.d, roomId, undefined).attrs,
      };
    } catch (e) {
      if (e instanceof PolicyViolationError) {
        auditPolicyViolation(roomId, undefined, [], e.rejected, 'rejected');
        console.log(`[invite] Beitritt abgelehnt room=${auditHash('room', roomId)} grund=policy rejected=[${e.rejected.join(',')}]`);
        send(ws, { type: 'invite-invalid', reason: 'policy', rejected: e.rejected });
        return;
      }
      throw e;
    }
  }
  // An invitation for an ad-hoc room is not evaluated: role and arrangement are decided by
  // the room id alone, otherwise there would be two routes to the same state.

  // Role from the invitation rather than from arrival order. The room store assigns it
  // "first come, first served" — for a scheduled call that is precisely the cause of the
  // problem. If the guest arrives first, a room without a host comes into being; the rest of
  // the server copes with that (maybeConnect only requires two confirmed participants), and
  // the guest can even verify in advance while waiting.
  const wanted: Role | undefined = invite ? (invite.role === 'host' ? 'caller' : 'callee') : undefined;

  // A scheduled room's roles come from the invitation alone; arrival only speaks for ad-hoc rooms.
  // Ad-hoc rooms hold two unless the host ticked "Gruppenanruf"; scheduled rooms keep their rules.
  //
  // In a scheduled GROUP call every guest comes through the same guest link, so that link cannot
  // own a seat: reclaiming by role handed each newcomer the seat of the guest before them and threw
  // that guest out (reported 2026-12-11). A group guest therefore takes a seat of their own, like a
  // guest in an ad-hoc group room; the same browser still resumes its seat by its client id, and a
  // dropped guest's seat is freed for a newcomer as there. The host link keeps reclaiming the
  // host's seat — there is one host.
  const groupGuest = !!invite && invite.g === true && isMultiParty() && wanted === 'callee';
  const joinOpts = {
    reclaimRole: groupGuest ? undefined : wanted,
    arrival: invite ? (groupGuest ? 'invited' as const : undefined) : arrival,
    groupOnlyIfOpen: !invite,
  };
  let result = ext.roomStore.join(roomId, ws, clientId, maxParticipants(), joinOpts);
  // The same browser returns with the OTHER invitation of the room — it held the guest seat and
  // now brings the host link, or the other way round. The store resumes by browser, so it hands
  // back the old seat, with its verification. Turning that seat into the other role would let a
  // guest who had nothing to present (and so counted as verified at once) become the host without
  // ever meeting the host gate, which only runs when a host's presentation arrives (security
  // review 2026-11-08). The old seat is given up instead, and the invitation's role is taken like
  // any reclaim: identity starts over, and the host presents — and meets the gate — like anyone.
  if (!('error' in result) && wanted && result.participant.role !== wanted) {
    const { room: switchedRoom, participant: oldSeat, replaced } = result;
    console.log(`[invite] ${oldSeat.role} (${clientId.slice(0, 8)}) returns with the ${wanted} invitation — old seat given up room=${auditHash('room', roomId)}`);
    if (replaced) {
      send(replaced, { type: 'session-taken-over' });
      try { replaced.close(4001, 'session taken over'); } catch { /* already closed */ }
    }
    leaveRoom(switchedRoom, oldSeat);
    result = ext.roomStore.join(roomId, ws, clientId, maxParticipants(), joinOpts);
  }
  if ('error' in result) {
    send(ws, { type: 'room-full' });
    console.log(`[room] Beitritt abgelehnt room=${roomId.slice(0, 8)} grund=${result.error}`);
    return;
  }

  const { room, participant, resumed } = result;
  // Second tab of the same person: the old tab lost the seat and must stop reclaiming it —
  // otherwise the two keep tearing the session away from each other.
  if (result.replaced) {
    send(result.replaced, { type: 'session-taken-over' });
    try { result.replaced.close(4001, 'session taken over'); } catch { /* already closed */ }
    console.log(`[room] ${participant.role} (${clientId.slice(0, 8)}) taken over in another tab`);
  }
  if (result.reclaimed) {
    console.log(`[invite] ${participant.role} reclaimed their seat via the invitation room=${roomId.slice(0, 8)}`);
    endSeatAuthority(participant);
    callAudio.vacate(room, participant);
  }
  if (result.evicted) endSeatAuthority(result.evicted);
  callAudio.setCapable(participant, canSendAudio);
  if (invite) {
    // First join into this room: adopt the agreed scope and pin it.
    if (!room.configPinned) {
      room.mode = invite.m;
      room.requestedAttrs = invite.r;
      room.disclosedAttrs = invite.d;
      room.openRoom = invite.g === true && isMultiParty();
      room.configPinned = true;
    }
  }
  // A page that does not know the room's mode would run it as something else. One from before
  // "Vor Ort" took the in-person check for a video call: it asked for camera and microphone, then
  // waited for a connection that never comes. It is refused before it is seated, and so is a page
  // older than MIN_PAGE_PROTOCOL. It can only say that the link does not work (`invite-invalid`
  // is the refusal it knows), so whoever is already in the room hears the reason — in person,
  // they can tell the other to update.
  const knowsMode = clientModes(modes).includes(room.mode);
  if (!knowsMode || pageProtocol(protocol) < MIN_PAGE_PROTOCOL) {
    refuseSeat(room, participant);
    console.log(`[join] outdated page (protocol=${pageProtocol(protocol)}, knows mode=${room.mode}: ${knowsMode}) — refused room=${auditHash('room', roomId)}`);
    const mode = knowsMode ? undefined : room.mode;
    send(ws, { type: 'invite-invalid', reason: 'outdated', mode });
    // Taking the seat back withdrew the agreements given so far (see withdrawConsents) — the
    // others see that first, and the reason after it, so it is what stays on their screen.
    if (room.participants.length) broadcastStatus(room);
    for (const p of room.participants) send(p.ws, { type: 'peer-outdated', mode });
    return;
  }
  // Channel binding: the fingerprint MUST be known before the offer, because it travels into
  // the wallet request. That is why the client generates its DTLS certificate up front and
  // reports it here, rather than at SDP exchange time. An unusable value is discarded (the
  // connection then runs without binding), never approximated.
  const fp = normalizeFingerprint(dtlsFingerprint);
  if (fp) {
    // Return with a DIFFERENT key (typically: page reloaded, the browser generates a fresh
    // certificate). The existing binding then applies to a key no longer in use — it lapses,
    // and so does the pending offer, so a new one is built with the currently valid
    // fingerprint. Better to demand another presentation than to claim a binding that points
    // at nothing.
    if (participant.dtlsFingerprint && participant.dtlsFingerprint !== fp) {
      if (participant.channelBound) {
        console.warn(`[channel-binding] ${participant.role} returns with a new key — binding lapses, another presentation required`);
        participant.verified = false;
        participant.confirmed = false; // an agreement given while verified does not outlive it
        participant.channelBound = false;
      }
      participant.offer = undefined;
      participant.pendingBinding = undefined;
    }
    participant.dtlsFingerprint = fp;
  } else if (dtlsFingerprint != null) {
    console.warn(`[channel-binding] unbrauchbarer Fingerprint verworfen (${participant.role})`);
  }
  console.log(`[join] ${participant.role} (${clientId.slice(0, 8)}) room=${auditHash('room', roomId)} resumed=${resumed} verified=${participant.verified} binding=${fp ? 'angefragt' : 'nein'} session=${auditHash('session', participant.sessionId)}`);
  firePlugins((p) => p.onJoin?.({ roomId: room.id, role: participant.role, clientId: participant.clientId, resumed }));

  // What this participant must present (attrsFor):
  //  - guest (callee): the attributes the host requested
  //  - host (caller): the attributes the host chose to disclose (none → anonymous)
  //  - host on an instance with a host list, not signed in yet: both names, for the sign-in
  //  - wantAuth (solo test path) changes nothing here: it must never lower the host's requirements
  if (participant.role === 'caller') {
    // Signed in earlier in this tab (./host-session): admitted without another sign-in. Checked
    // against the list as it stands now. A token that does not admit is simply ignored — the
    // page then shows the sign-in, as without one.
    if (hostGateActive() && !participant.admitted && hostSessionAdmits(hostSession)) {
      // A sign-in request made for this seat before asks for both names; the call may show less.
      dropPresentation(participant);
      participant.admitted = true;
      console.log(`[host-gate] host admitted by the tab's sign-in room=${auditHash('room', roomId)}`);
    }
  }
  // Without a verifier the room's defaults (family name both ways) cannot be met: nobody is
  // asked for anything, so every participant counts as verified-anonymous right below.
  if (VERIFIER_OFF) { room.requestedAttrs = []; room.disclosedAttrs = []; }
  const requiredAttrs = VERIFIER_OFF ? [] : attrsFor(room, participant);
  // Decide the "nothing to present" case up front so the very first status is correct.
  // Covers both anonymous (empty) and derived-only sets — see ./wrp-policy.
  if (!participant.verified && !requiresWalletPresentation(requiredAttrs)) participant.verified = true;

  send(ws, { type: 'joined', role: participant.role, peerId: participant.peerId, resumed, protocol: PROTOCOL });
  // Back within the grace window: the others were told `peer-away`, so they hear the end of it.
  if (resumed) for (const peer of ext.roomStore.peersOf(room, participant)) send(peer.ws, { type: 'peer-back', from: participant.peerId });
  broadcastStatus(room);
  maybeConnect(room); // a resumed-and-confirmed participant jumps straight to the call

  if (participant.verified) return; // nothing to present (or resumed-verified)

  try {
    if (!participant.offer && !(await ensureAuthOffer(participant, requiredAttrs, origin, roomId))) return;
    send(ws, { type: 'auth', uri: participant.offer!.uri, crossDeviceUri: participant.offer!.crossDeviceUri });
  } catch (e: any) {
    console.error('[eudiplo] offer failed:', e?.body || e?.message || e);
    send(ws, { type: 'error', message: 'EUDIPLO verifier offer failed' });
  }
}

// Load the modules BEFORE serving, so every request sees a fully initialized set. Without
// EUDI_MODULES this resolves at once to the Community defaults.
loadExtensions().then((resolved) => {
  ext = resolved;
  FEATURES_OFF = parseFeaturesOff(undefined, ext.enabledFeatures);
  // Point the always-on audit log at the resolved verification sink. Community's sink is
  // a no-op, so the audit log is the only record; Pro's is the retainable trail.
  setAuditForwarder((ev) => {
    try { Promise.resolve(ext.verificationSink.record(ev)).catch((e) => console.warn('[audit] sink failed:', e?.message || e)); }
    catch (e: any) { console.warn('[audit] sink failed:', e?.message || e); }
  });
  // Load (and log) the in-call credential catalog up front, so a broken/missing file
  // is visible at startup — not first when a host opens the request menu.
  // The catalog comes from the module that provides it (@whosit/nachweise), not from a file.
  setCatalogSource(ext.credentialCatalog ?? null);
  if (enabledFeatures().has('in-call-credentials')) loadCatalog();
  // Call minutes, from the file of earlier runs (./usage).
  initUsage();
  beginCallAudioModules();
  // Check the configuration BEFORE the port is open. An incompletely configured instance
  // should not fail first at the initial wallet check in production — there the error is a 401
  // from EUDIPLO and nobody knows which value was missing. Names variables only, never values
  // (see ./core/startup-checks).
  assertProductionConfig({ embedEnabled: enabledFeatures().has('embed') });
  // The net under every promise nobody awaits: log it, keep running. Without it Node ends the
  // process on the first one — and with it every call on this instance (all state is in memory).
  process.on('unhandledRejection', (e) => {
    console.error('[process] unhandled rejection:', e instanceof Error ? e.stack || e.message : e);
  });
  server.listen(PORT, () => {
    console.log(`whosit-web listening on :${PORT}`);
    console.log(`Edition: ${CONFIGURED_EDITION}${PROMO_ALL_PRO ? ' + PROMO (effective: pro)' : ''}`);
    console.log(`WRP policy: name=${activePolicyName()} purpose=${WRP_PURPOSE_ID} attrs=[${policyDescriptor().allowedAttributes.join(',')}] retention=none enforcement=${policyDescriptor().enforcement}`);
    // Under WHOSE registration this instance queries wallets. The worst mix-up is an instance
    // requesting under someone else's identity — it would otherwise go unnoticed, because the
    // interface would be branded and the request would work.
    console.log(VERIFIER_OFF
      ? 'Verifier: NONE (EUDI_VERIFIER=none) — no wallet verification, every call is anonymous'
      : `Verifier: eudiplo-tenant=${verifierTenantId()}${isDefaultVerifierTenant() ? ' (Standard)' : ''}`);
    // Who the person being asked will be told is asking. Unlike the warning further down, this
    // one is not about a misconfiguration — it reports a property of a branded instance
    // that the operator should be able to confirm at a glance.
    {
      const w = relyingPartyWarning(RELYING_PARTY);
      if (w) console.log(w);
    }
    if (TEST_INSTANCE) console.log(`Test instance (${TEST_INSTANCE.testIds ? 'EUDI_TEST_IDS: test IDs are accepted' : 'EUDI_TEST_INSTANCE'})`);
    // A narrowed instance asks for less than its registration permits. Report both, because
    // "which attributes does this instance request" is the first question in any data
    // protection review and the answer is now in two places.
    {
      const p = policyDescriptor();
      if (p.narrowed) {
        console.log(`WRP narrowing (EUDI_WRP_NARROW): asking for [${p.allowedAttributes.join(', ')}] of the [${p.registrationPermits.join(', ')}] this policy permits`);
      }
    }
    // Make it visible whether the gate applies. An access control whose state you cannot see
    // is one you rely on mistakenly.
    console.log(hostGateActive()
      ? `Host gate: ACTIVE, ${hostGateSize()} person(s) admitted`
      : 'Host gate: off — anyone can host on this instance');

    // Operator pages: report what was actually found. A mistyped path would otherwise only
    // surface when a visitor clicks the imprint — and an instance without an imprint is a legal
    // problem, not a cosmetic one.
    if (OPERATOR) {
      if (holdsDataDir(OPERATOR)) console.warn(`⚠️  EUDI_OPERATOR_PAGES (${OPERATOR.dir}) contains the data directory — nothing is served from it. Put the pages in a directory of their own.`);
      const missing = OPERATOR_PAGES.filter((x) => !OPERATOR.available.includes(x));
      console.log(`Operator pages: ${OPERATOR.available.join(', ') || 'NONE FOUND'} in ${OPERATOR.dir}`
        + (missing.length ? ` — not provided: ${missing.join(', ')}` : ''));
      // A details file that does not parse would otherwise show the placeholder without a word.
      const i = readImprint(OPERATOR);
      if (i && 'fehler' in i) console.log(`⚠️  impressum.json is not used: ${i.fehler} — the imprint shows the placeholder`);
      else if (i && !resolveOperatorPage(OPERATOR, '/impressum')) console.log('Imprint: from impressum.json');
      const d = readPrivacy(OPERATOR);
      if (d && 'fehler' in d) console.log(`⚠️  datenschutz.json is not used: ${d.fehler} — the privacy notice shows the placeholder`);
      else if (d && !resolveOperatorPage(OPERATOR, '/datenschutz')) {
        if (generatedPrivacyNotice()) {
          const stumm = (ext.modules ?? []).filter((m) => !m.privacy).map((m) => m.id);
          console.log('Privacy notice: built from datenschutz.json and this configuration'
            + (stumm.length ? ` — ⚠️  modules without a privacy paragraph: ${stumm.join(', ')}` : ''));
        } else console.log('⚠️  datenschutz.json is not used: no controller — neither a valid impressum.json nor "verantwortlich"');
      }
    }
    console.log(staffGateActive()
      ? 'Staff token: ACTIVE — appointments only with a valid link'
      : 'Staff token: off — any visitor can issue appointments');
    if (enabledFeatures().has('planned-invites') && !staffGateActive()) {
      console.log('⚠️  planned-invites is enabled but EUDI_STAFF_SECRET is not set: POST /invite is open to anyone who can reach this server. Set EUDI_STAFF_SECRET to restrict who can issue appointments.');
    }
    // Make disabled functions visible. A switch whose state you cannot see is one you rely on
    // mistakenly — and in operation people otherwise spend a long time hunting for why a
    // button is missing.
    if (FEATURES_OFF.off.size) {
      console.log(`Disabled (EUDI_FEATURES_OFF): ${[...FEATURES_OFF.off].join(', ')}`);
    }
    if (FEATURES_OFF.unknown.length) {
      console.log(`⚠️  EUDI_FEATURES_OFF names unknown features: ${FEATURES_OFF.unknown.join(', ')} — typo, or the feature of a module that is not loaded? Valid names are in src/core/features.ts, the loaded modules' manifests and GET /capabilities.`);
    }
    if (FEATURES_OFF.refused.length) {
      console.log(`⚠️  Not switchable, therefore ignored: ${FEATURES_OFF.refused.join(', ')} — the verified call and the privacy guarantees (attribute whitelist, pseudonym, PII-free record) apply in every instance. A guarantee you can switch off would not be one.`);
    }
    if (activePolicyName() !== 'p2p-call' && isDefaultVerifierTenant()) {
      console.log(`⚠️  This instance runs under WRP policy "${activePolicyName()}" but queries wallets through the DEFAULT verifier tenant. The wallet will therefore show the default identity, not the authority's — the request would run under someone else's registration. An authority instance needs its OWN EUDIPLO tenant with its own certificate (EUDIPLO_CLIENT_ID). Until then the verification dialogue discloses the gap to whoever is asked (see src/relying-party.ts); that makes it honest, not correct.`);
    }
    if (!wrpStrict()) {
      console.log('ℹ️  WRP enforcement is TRANSITIONAL (EUDI_WRP_STRICT unset): out-of-scope attribute requests are narrowed to the whitelist + audited, not refused. Set EUDI_WRP_STRICT=on once the updated app/clients have rolled out.');
    }
    if (PROMO_ALL_PRO) {
      console.log('🎁 LAUNCH PROMO active (EUDI_PROMO_ALL_PRO) — full Pro feature set free for EVERYONE, no gate. Unset to switch back to the configured edition.');
    }
    if (!(TURN_URL && TURN_SECRET) && TURN_PUBLIC_FALLBACK) {
      console.log('⚠️  No own TURN server configured (TURN_URL/TURN_SECRET): /ice hands out the public relay openrelay.metered.ca with shared credentials, so callers\' IP addresses reach that third party. Configure TURN_URL and TURN_SECRET, or set TURN_PUBLIC_FALLBACK=off.');
    }
    // What the wallet will be shown, read back from the verifier — then every six hours, so a
    // certificate running out is noticed while there is time (./verifier-status).
    setTimeout(() => { void verifierStatusRound(); }, 2000).unref();
    // A second round once the first PID config has been saved, so the registration certificate
    // EUDIPLO holds for it is in the first full report.
    setTimeout(() => { void verifierStatusRound(); }, 90_000).unref();
    setInterval(() => { void verifierStatusRound(); }, 6 * 60 * 60_000).unref();
    console.log(`PUBLIC_URL (env) = ${PUBLIC_URL}`);
    if (!process.env.PUBLIC_URL || PUBLIC_URL.includes('CHANGE-ME') || PUBLIC_URL.startsWith('http://localhost')) {
      console.log('ℹ️  No explicit PUBLIC_URL set — webhook origin is derived per-request from x-forwarded-host/proto (works behind a reverse proxy).');
    }
  });
});
