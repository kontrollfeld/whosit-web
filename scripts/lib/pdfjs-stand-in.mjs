// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Module hook: public/vendor/pdfjs is replaced by a stand-in that "draws" when the test says so
 *  (globalThis.pdfDraw), because Node has no canvas. Used by test-doc-ceremony.mjs. */
const SOURCE = `
export const GlobalWorkerOptions = {};
export const getDocument = ({ data }) => ({ promise: Promise.resolve({
  numPages: 1, destroy() {},
  getPage: async () => ({
    getViewport: () => ({ width: 100, height: 100 }),
    render: () => ({ promise: Promise.resolve(globalThis.pdfDraw(data)) }),
  }),
}) });`;
export async function load(url, context, next) {
  return url.includes('/vendor/pdfjs/pdf.min.mjs') ? { format: 'module', source: SOURCE, shortCircuit: true } : next(url, context);
}
