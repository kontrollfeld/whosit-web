// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The registrars whose signature under a registration certificate this service accepts — data
 * only, pinned by copy.
 *
 * They matter for one policy, `own-registration` (./wrp-policy): there the purpose and the
 * attributes come out of the certificate, so whoever can sign one decides what a wallet is asked.
 * That is why this list is source code and has no environment variable: with one, an operator
 * could name a CA of their own and grant themselves any request.
 *
 * Germany: the EUDI Hub's CAs for REGISTRATION certificates, published at
 * https://eudi-hub.gov.de/trust/ (copied 2026-12-27). Not its access certificate CAs — an access
 * certificate names a party and grants nothing. A new CA of the registrar means a new entry here;
 * several per environment are allowed, for the time in which a registrar changes over. Another
 * country's registrar is one more entry.
 */
export interface RegistrarCa {
  /** `sandbox`: a certificate for trying things out; the policy says so (status 'sandbox-only'). */
  environment: 'live' | 'sandbox';
  pem: string;
}

export const REGISTRAR_CAS: RegistrarCa[] = [
    { environment: 'live', pem: `-----BEGIN CERTIFICATE-----
MIIDXzCCAuagAwIBAgIUASlXlNuFTHnAYRRJSsjTBxfOS4swCgYIKoZIzj0EAwMw
gYsxCzAJBgNVBAYTAkRFMRowGAYDVQQKDBFDb21tb24gQ29kZXMgR21iSDEiMCAG
A1UEYQwZTlRSREUtREVGMTEwM1IuSFJCMjg4MjE5QjERMA8GA1UECwwIRVVESSBI
dWIxKTAnBgNVBAMMIENvbW1vbiBDb2RlcyBFVURJIEh1YiBSb290IENBIDAxMB4X
DTI2MTAwNTEzNTIxNloXDTQxMDkzMDEzNTIxNlowgaAxCzAJBgNVBAYTAkRFMRow
GAYDVQQKDBFDb21tb24gQ29kZXMgR21iSDEiMCAGA1UEYQwZTlRSREUtREVGMTEw
M1IuSFJCMjg4MjE5QjERMA8GA1UECwwIRVVESSBIdWIxPjA8BgNVBAMMNUNvbW1v
biBDb2RlcyBFVURJIEh1YiBSZWdpc3RyYXRpb24gQ2VydGlmaWNhdGVzIENBIDAx
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEiDrWJ2Hx3ML3fRT9TrIllAvcmP3KgpdS
C7m2QoeUIJQeqNLlNPb09EF5wATq+WH5wgkyW1Xz3OiWXFDAwr67sOztWnJoHnjP
axAIY53RwxRW4iL82OsiiZSlQVpP8/ZIo4HzMIHwMB0GA1UdDgQWBBRyZ1Jojor5
3MammSEKzOD+O8IXvDAfBgNVHSMEGDAWgBTKcQZN+tghplILJVWV3OriFwuE1TAS
BgNVHRMBAf8ECDAGAQH/AgEAMA4GA1UdDwEB/wQEAwIBBjBGBgNVHSAEPzA9MDsG
DCsGAQQBhIZkAwEBATArMCkGCCsGAQUFBwIBFh1odHRwczovL2V1ZGktaHViLmdv
di5kZS90cnVzdDBCBggrBgEFBQcBAQQ2MDQwMgYIKwYBBQUHMAKGJmh0dHBzOi8v
ZXVkaS1odWIuZ292LmRlL3RydXN0L3Jvb3QucGVtMAoGCCqGSM49BAMDA2cAMGQC
MF5/QFMa8Kh4ksp3+NoHPnrHdsUTvTAG1npS7Ymc+IqcVII1suaUoH3klPryjB4J
iQIwLapaAM09tkrkuAsyP8Y3o5mAZd7gcjhVfV/bOoyIFIxutcU/mPpx/f+XjP7I
c5Sc
-----END CERTIFICATE-----` },
    { environment: 'sandbox', pem: `-----BEGIN CERTIFICATE-----
MIIDeTCCAv6gAwIBAgIUPpkhpcefKFP+Whza7MefxPj0QuwwCgYIKoZIzj0EAwMw
gZMxCzAJBgNVBAYTAkRFMRowGAYDVQQKDBFDb21tb24gQ29kZXMgR21iSDEiMCAG
A1UEYQwZTlRSREUtREVGMTEwM1IuSFJCMjg4MjE5QjERMA8GA1UECwwIRVVESSBI
dWIxMTAvBgNVBAMMKENvbW1vbiBDb2RlcyBFVURJIEh1YiBTYW5kYm94IFJvb3Qg
Q0EgMDEwHhcNMjYxMDA3MTIwNDU0WhcNNDExMDAyMTIwNDU0WjCBqDELMAkGA1UE
BhMCREUxGjAYBgNVBAoMEUNvbW1vbiBDb2RlcyBHbWJIMSIwIAYDVQRhDBlOVFJE
RS1ERUYxMTAzUi5IUkIyODgyMTlCMREwDwYDVQQLDAhFVURJIEh1YjFGMEQGA1UE
Aww9Q29tbW9uIENvZGVzIEVVREkgSHViIFNhbmRib3ggUmVnaXN0cmF0aW9uIENl
cnRpZmljYXRlcyBDQSAwMTB2MBAGByqGSM49AgEGBSuBBAAiA2IABFPYeG88TIl8
ALaxydF/oQkdnNTQ5HbLUlMznLRD8B+rCyIHqUBJHOdzIoBLeLJtCqVMwA80BwfP
fLxpNmn82DhPiA6EuFRzATESVEU4HJJvh469MfrojrvKUDwG/9pA5KOB+zCB+DAd
BgNVHQ4EFgQUnvqCqd17y7t1dVUZ6fQT0SSzdeMwHwYDVR0jBBgwFoAUah7EJ5jA
StOnK45XIEUsqEea1zIwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMC
AQYwRgYDVR0gBD8wPTA7BgwrBgEEAYSGZAMBAQEwKzApBggrBgEFBQcCARYdaHR0
cHM6Ly9ldWRpLWh1Yi5nb3YuZGUvdHJ1c3QwSgYIKwYBBQUHAQEEPjA8MDoGCCsG
AQUFBzAChi5odHRwczovL2V1ZGktaHViLmdvdi5kZS90cnVzdC9zYW5kYm94LXJv
b3QucGVtMAoGCCqGSM49BAMDA2kAMGYCMQCYgZEiDY2j823Re8PUldIVLIDyzvDX
XIDGiU2lmr73Y5wWAGKf9rSAT1A8w76E9gECMQDd75N4qVY1i7+BUQ+c3cfPzyGM
FMYfQlyKHotcFQ4Yd1sOixz7XSzmyiRFmog/6/c=
-----END CERTIFICATE-----` },
];
