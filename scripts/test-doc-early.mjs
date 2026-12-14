// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The in-call document share (public/qes/doc-share.js): an offer that arrives on the 'qes'
 * channel while the module is still loading must not be lost. app.js holds such messages and
 * hands them over with the channel; this checks that the module shows the offer from them.
 *
 * Runs the browser module in Node against a minimal stand-in for the DOM.
 *
 * Usage: npm run test:doc-early
 */
let failures = 0;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`);
  if (!ok) failures++;
};

// Every element the module asks for: remembers hidden/textContent, ignores the rest.
const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    const el = {
      id, hidden: true, textContent: '', value: '', style: {}, dataset: {}, children: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {},
      appendChild(c) { this.children.push(c); return c; }, append() {}, replaceChildren() {},
      querySelector: () => null, querySelectorAll: () => [], scrollIntoView() {}, focus() {},
      getContext: () => null, getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
    };
    elements.set(id, el);
  }
  return elements.get(id);
}
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.document = {
  getElementById: element,
  createElement: (tag) => element(`new-${tag}-${elements.size}`),
  addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
};

const { createDocShare } = await import('../public/qes/doc-share.js');
// Whatever the module asks of app.js: a name for the peer, no-ops for the rest.
const ctx = new Proxy({ peerName: () => 'Erika', getPeerName: () => 'Erika' }, {
  get: (t, k) => (k in t ? t[k] : () => undefined),
});
const share = createDocShare(ctx);

const sent = [];
const channel = { readyState: 'open', binaryType: 'blob', send: (d) => sent.push(d), close() {} };
const offer = JSON.stringify({
  q: 'doc-offer', docId: 'd1', name: 'vertrag.pdf', size: 20000, sha256: 'ab'.repeat(32),
  chunkSize: 16 * 1024, chunks: 2,
});

console.log('\nAn offer that arrived before the module was loaded');
share.adoptChannel('peer-1', channel, [offer]);
check('the offer is shown for acceptance', element('qes-offer').hidden === false, `hidden=${element('qes-offer').hidden}`);
check('it names the document', /vertrag\.pdf/.test(element('qes-offer-text').textContent), element('qes-offer-text').textContent);
check('nothing is refused as busy', !sent.some((d) => /"busy"/.test(d)), sent.join(' | '));
check('the channel now has the module\'s own handler', typeof channel.onmessage === 'function');

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
