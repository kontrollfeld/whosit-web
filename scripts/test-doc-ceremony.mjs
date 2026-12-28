// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Signing a document together (public/qes/doc-share.js) against a partner who does not play by the
 * rules (security audit 2026-12-28). The second signer signs only a version that extends the agreed
 * document, that is on their screen, and that they agreed to after it was shown.
 *
 * The browser module runs unchanged; the partner is scripted, the PDF display a stand-in
 * (./lib/pdfjs-stand-in.mjs) that the test can hold back or let fail.
 *
 * Usage: npm run test:doc-ceremony
 */
import { register } from 'node:module';
import { webcrypto } from 'node:crypto';
register('./lib/pdfjs-stand-in.mjs', import.meta.url);
globalThis.crypto ??= webcrypto;
globalThis.self = globalThis;

let failures = 0;
const check = (name, ok, detail) => { console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(10)) if (f()) return true; return false; };

let elements;
function element(id) {
  if (!elements.has(id)) {
    const on = {};
    const el = {
      id, hidden: true, textContent: '', value: '', style: {}, dataset: {}, children: [], disabled: false, clientWidth: 600, checked: true,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener: (n, f) => { (on[n] ??= []).push(f); }, click() { (on.click ?? []).forEach((f) => f()); },
      appendChild(c) { this.children.push(c); return c; }, append() {}, insertBefore() {}, insertAdjacentElement() {},
      closest: () => null, scrollIntoView() {}, getContext: () => ({}),
      querySelector: () => element(`${id}>q`),
      get parentElement() { return element(`${id}^`); },
    };
    elements.set(id, el);
  }
  return elements.get(id);
}
globalThis.window = { addEventListener() {}, devicePixelRatio: 1 };
globalThis.document = { getElementById: element, createElement: (t) => element(`new-${t}-${elements.size}`) };
globalThis.fetch = async () => ({ ok: true, json: async () => ({ providers: [{ id: 'mock', kind: 'mock', label: 'Demo', maxLevel: 'B-B' }] }) });

const { createDocShare } = await import('../public/qes/doc-share.js');
const pades = await import('../public/qes/pades.js');
const { makeDemoCert, buildDetachedCms } = await import('../public/qes/providers.js');

function pdf(text) {
  const stream = `BT /F1 20 Tf 50 700 Td (${text}) Tj ET`;
  const objs = [null, '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let out = '%PDF-1.4\n'; const at = [];
  for (let i = 1; i < objs.length; i++) { at[i] = out.length; out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + at.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  return new TextEncoder().encode(`${out}trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
const hex = (b) => Buffer.from(b).toString('hex');
const sha = async (b) => hex(await crypto.subtle.digest('SHA-256', b));
const max = await makeDemoCert({ givenName: 'Max', familyName: 'Muster' });
const maxSigns = async (bytes, first = true) => (await pades.addSignature(bytes, {
  provider: { sign: async (d) => ({ cms: await buildDetachedCms(d, max.cert, max.keys.privateKey), subject: max.subject }) },
  signerName: 'Max Muster', reason: 'test', firstSignature: first,
})).bytes;
const text = (b) => Buffer.from(b).toString('latin1');

const AGREED = pdf('Visit confirmed'), OTHER = pdf('I owe 50000 EUR');
const draw = { shown: '', hold: null, fail: false };
globalThis.pdfDraw = async (data) => { if (draw.hold) await draw.hold; if (draw.fail) throw new Error('no picture'); draw.shown = text(data); };

/** Erika's page with a document both see and the ceremony agreed to; `v` is the scripted partner. */
async function erika() {
  elements = new Map(); Object.assign(draw, { shown: '', hold: null, fail: false });
  const sent = [], channel = { readyState: 'open', send: (d) => { if (typeof d === 'string') sent.push(JSON.parse(d)); }, close() {}, addEventListener() {} };
  const share = createDocShare({
    getPeer: () => ({ peerId: 'p', name: 'Max Muster', pc: {} }), getSelfIdentity: () => ({ givenName: 'Erika', familyName: 'Beispiel' }),
    getPeerIdentity: () => ({ givenName: 'Max', familyName: 'Muster' }), addChat() {}, onIdle() {}, onBinding() {},
  });
  share.adoptChannel('p', channel);
  const say = (o) => channel.onmessage({ data: JSON.stringify(o) });
  const v = {
    sent, say, has: (q, f = () => true) => sent.some((m) => m.q === q && f(m)),
    async deliver(docId, bytes) {
      const size = 16 * 1024, chunks = Math.ceil(bytes.length / size);
      say({ q: 'doc-offer', docId, name: 'paper.pdf', size: bytes.length, sha256: await sha(bytes), chunkSize: size, chunks });
      if (docId === 'd1') element('qes-accept').click();
      for (let i = 0; i < chunks; i++) {
        const part = bytes.subarray(i * size, (i + 1) * size), frame = new Uint8Array(4 + part.length);
        new DataView(frame.buffer).setUint32(0, i); frame.set(part, 4); channel.onmessage({ data: frame.buffer });
      }
    },
    async signedVersion(step, bytes) { say({ q: 'signed', cid: 'c1', step, subject: 'Max Muster', sha256: await sha(bytes) }); await v.deliver(`c1:${step}`, bytes); },
    signed: () => v.has('signed'), aborted: () => sent.find((m) => m.q === 'cer-abort')?.reason,
    asked: () => element('qes-cer-confirm').hidden === false, yes: () => element('qes-cer-accept').click(),
  };
  await v.deliver('d1', AGREED);
  if (!await until(() => element('qes-sign').hidden === false)) throw new Error('no signing offered');
  say({ q: 'ceremony-start', cid: 'c1', docId: 'd1' });
  v.yes();
  return v;
}

const V1 = await maxSigns(AGREED);

console.log('\nThe honest way');
{
  const v = await erika(); await v.signedVersion(1, V1);
  check('after the partner has signed, the second signer is asked again', await until(v.asked), v.aborted());
  check('nothing is signed before that', !v.signed());
  v.yes();
  check('then it is signed', await until(v.signed), v.aborted());
}

console.log('\nAnother document than the agreed one');
{
  const v = await erika(); await v.signedVersion(1, await maxSigns(OTHER));
  await until(v.aborted);
  check('refused', v.aborted() === 'prefix-violation' && !v.signed(), v.aborted());
}
{
  const v = await erika(); await v.signedVersion(1, new Uint8Array([...AGREED, 10, 10]));
  await until(v.aborted);
  check('a "signed" version without a signature: refused', v.aborted() === 'signature-missing', v.aborted());
}
{
  const v = await erika(); const longer = new Uint8Array([...V1, ...new TextEncoder().encode('\n4 0 obj\n(new)\nendobj\n')]);
  await v.signedVersion(1, longer); await until(v.aborted);
  check('something added after the signature: refused', v.aborted() === 'signature-missing', v.aborted());
}
{
  const v = await erika(); await v.signedVersion(2, V1);
  await until(v.aborted);
  check('a step out of order: refused', v.aborted() === 'unexpected-version', v.aborted());
}

console.log('\nWhat is signed is what is shown');
{
  const v = await erika(); draw.fail = true; await v.signedVersion(1, V1);
  await until(v.aborted);
  check('a version that cannot be displayed is not signed', v.aborted() === 'not-displayed' && !v.signed(), v.aborted());
}
{
  const v = await erika();
  let go; draw.hold = new Promise((r) => { go = r; });
  await v.signedVersion(1, V1); await sleep(300);
  const V2 = await maxSigns(V1, false);
  await v.signedVersion(2, V2); await sleep(100);
  check('while version 1 is being displayed, no other is taken', v.has('doc-error', (m) => m.docId === 'c1:2'), JSON.stringify(v.sent.slice(-2)));
  check('and nothing is asked before it is on the screen', !v.asked());
  draw.hold = null; go();
  check('then it is asked, with version 1 shown', await until(v.asked) && draw.shown === text(V1), v.aborted());
  v.say({ q: 'signed', cid: 'c1', step: 2, sha256: await sha(V2) }); await v.deliver('c1:2', V2); await sleep(50);
  check('nor while the question is open', v.sent.filter((m) => m.q === 'doc-error').length >= 2 && v.asked());
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
