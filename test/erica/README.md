# Conformance tests with ERICA

[ERICA](https://gitlab.opencode.de/bmi/eudi-wallet/erica) is the BMI's wallet simulator for relying
parties. This directory runs it against **this** app with a real EUDIPLO in between. That is the
first test in the repository where the cryptography is real; every other test uses a fake verifier.

**Test stack only.** The trust list here trusts ERICA's signer certificates, whose private keys are
public in the ERICA repository. Anyone can sign a PID with them. Never put them into a real
EUDIPLO; that is also why ERICA is not deployed anywhere.

## Running

```bash
npm run test:erica        # local stack, all scenarios; exit code = failed hard checks
npm run test:erica:next   # the same against the next EUDIPLO major (11.3.0)
npm run test:erica:down   # remove the containers; do so before changing the version

# Request check against a live instance (validation only, nothing is presented):
EUDIPLO_LIVE_URL=https://verifier.example \
EUDIPLO_LIVE_CLIENT_ID=… EUDIPLO_LIVE_CLIENT_SECRET=… \
npm run test:erica:live   # optional: EUDIPLO_LIVE_REQUEST_ID=<verifier config id>
```

The first run pulls the ERICA image (0.1.0, pinned by digest). The report is written to `report/junit.xml`,
and ERICA's full sessions to `report/sessions.json`.

## What runs

| Service | What it is |
|---|---|
| `erica` | ERICA 0.1.0, the released image, pinned by digest in `docker-compose.yml` |
| `eudiplo` | EUDIPLO 10.1.0, the same version as production, set up by config import from `eudiplo/` |
| `app` | this app with `pid_mdoc,pid_sdjwt`; the wallet picks the format |
| `app-bound` | this app with `pid_sdjwt` and `EUDI_CHANNEL_BINDING=on` |
| `runner` | `scripts/test-erica.mjs`, plain Node 22 without dependencies |

The EUDIPLO import (`eudiplo/whosit/`) holds no private key: the access certificate and the
trust-list signing key are generated at every start (`keySource: regenerate`).

Each scenario opens a room of two: the host verifies with a normal PID, then the guest presents
what the scenario says. Hard checks are about the app: is the guest verified exactly when the
presentation is good, is the name right, does nothing unrequested reach the other side.

## Where the script does a wallet's work itself

- **It fetches the `request_uri` and gives ERICA the request by value.** ERICA only fetches HTTPS
  from public IPs (SSRF guard, not configurable). Inside Docker, both conditions fail. ERICA's
  JAR checks still run on the request passed by value.
- **It encrypts and POSTs the response itself.** ERICA puts `iss`, `aud` and `nonce` into the
  `direct_post.jwt` payload, a leftover from JARM. OpenID4VP 1.0 has only `vp_token` and `state`
  there, and EUDIPLO 9.1 answers unknown keys with HTTP 400. So no ERICA response would ever arrive.
  ERICA's error modes all live inside the `vp_token`, so nothing is lost.

## Known gaps of ERICA 0.1.0

- **No format preference.** ERICA presents the first credential of the DCQL query; the
  `preferredFormat` the script used to send is gone. The script narrows the query to the scenario's
  format before handing it over, and stops the scenario if ERICA answers in another one. Without
  that, every SD-JWT error mode ran as a valid mdoc and "passed" (found when moving to 0.1.0).
- **No `transaction_data`.** ERICA refuses a request that carries it. The binding scenario removes
  it before handing the request over, so ERICA answers like a wallet that drops the binding, and
  asserts that such a wallet is **refused**.
- **The mdoc age claim in the EU namespace.** ERICA names every PID mdoc element under
  `eu.europa.ec.eudi.pid.1`, `age_over_NN` included, and rejects paths in another namespace. The
  German PID rulebook 1.0.1 puts `age_over_NN` in `eu.europa.ec.eudi.pid.de.1`. The stack therefore
  sets `PID_MDOC_AGE_NAMESPACE` to the doctype, and the mdoc age path a German wallet is asked
  for is not exercised here. Only a test with a real wallet covers it.
- `MODIFIED_CLAIMS` changes a value before signing, so the result is a validly signed PID, not a
  tampered one. Not a scenario.
- `WRONG_ISSUER` sets `iss` to a foreign DID but signs with the trusted signer key. EUDIPLO trusts
  the signer certificate from the trust list, not the `iss` string, and accepts. Recorded, not
  enforced.
- `MALFORMED_SD_JWT` and `FORMAT_MISMATCH` are listed but not implemented in the generator (they
  produce the normal PID). Not scenarios.

- `profile.verifier_info.presence` fails on every request: the PID profile reads
  `request.verifierInfo` after ERICA itself renamed it to `verifier_info`. Skipped; live mode
  checks `verifier_info` itself.

`profile.iss.presence` is shown, not enforced: ERICA demands `iss` in the request object,
OpenID4VP 1.0 does not (RFC 9101 recommends it). EUDIPLO 9.1 builds the request object without it,
and the app has no say in that.

Local-only findings are skipped too: `response_uri` over plain HTTP, and the self-signed access
certificate that no registrar has signed. In live mode they count. Locally ERICA never gets as
far as its PID profile checks (55 in live mode, 31 locally with 0.1.0): a local-only error ends the
validation first.

## Findings so far

- ERICA warns that the request object is valid for 60 minutes (`syntax.jwt.exp.duration`, it
  recommends 5–10). This comes from the EUDIPLO configuration, not from the app.
- EUDIPLO drops webhooks to HTTP and private addresses **without a log line** unless
  `OUTBOUND_URL_ALLOW_HTTP` and `OUTBOUND_URL_ALLOW_PRIVATE_NETWORK` are set. Worth remembering if
  a self-hosted instance never hears back.
- EUDIPLO pins the **signer** certificate from a trust list ("Pinned mode: leaf"), not the CA. The
  trust list therefore holds ERICA's two signer certificates, not its root.
- On a failed presentation, EUDIPLO 9.1 puts the reason in `outcome.result` and `outcome.message`.
- EUDIPLO 10.1.0 (2026-11-25): every hard check passes as with 9.1, with the same skips. The
  trust list file needs schema v2, with `contactUri` and `website` on each entry; without them the
  whole tenant import fails (`TRUST_LIST_CONTACT_URI_MISSING`). Client and key chain files in
  schema v1 are still accepted.
- EUDIPLO 11.3.0 (2026-12-29, `test:erica:next`): every hard check passes as with 10.1.0, also after
  a restart of the app, when each config already exists. It needs an import of its own
  (`eudiplo-11/`): `info.json` as a document, the trust list in schema v3 with `scheme`, and the
  client secret written out, since a secret field takes no default any more.
- ERICA 0.1.0 (2026-12-04): every hard check passes. `INVALID_SIGNATURE` (which crashed inside
  ERICA before) and `mdoc · EXPIRED` (which ERICA ignored before) now run and are refused, and
  `WRONG_CREDENTIAL_TYPE` is new.
- A join and a `set-config` right after it ask for two offers at once. Since offers that are
  replaced get deleted at the verifier, the one the client saw first could be gone by the time a
  wallet answered; before that, the older offer could win. Only the latest offer asked for is kept
  now (`offerSeq`, 2026-11-05).

## Bumping ERICA

1. Change the image tag and its digest in `docker-compose.yml`
   (`docker manifest inspect -v registry.opencode.de/bmi/eudi-wallet/erica:<version>`).
2. If the signer certificates changed (`src/security/issuer/*-signer-certificate.pem` in ERICA),
   update `whosit/trust-lists/erica.json` in `eudiplo/` and `eudiplo-11/`.
3. Run `npm run test:erica`. Recheck each item under "Known gaps" above; an item that ERICA has
   fixed should become a hard check.
