// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Functions of a module that hear the call — subtitles, for example (server: src/call-audio.ts).
 *
 * This file asks for the agreement, shows for as long as it runs that it runs, and sends this
 * device's OWN microphone while the server says that everybody has agreed. The others' voices are
 * never sent from here: each page answers for its own. Muted means nothing is sent.
 *
 * Loaded by app.js when the instance offers such a function or somebody starts one.
 *
 * ctx: { t, locale(), send(obj), sendAudio(buffer), stream(), muted(), audioContext(), peerName(id),
 *        myPeerId(), myName(), apiUrl(path), note(text), refreshOffers(),
 *        top (the row at the top of the call), dropdown(btn, menu, onToggle), offers(), startable() }
 */
const LINE_MS = 9000;
const MAX_LINES = 3;

export function createCallAudio(ctx) {
  const { t } = ctx;
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids.filter((k) => k !== null && k !== undefined));
    return e;
  };
  let state = { runs: [], language: '', links: [], past: [] };
  let over = false;
  let hidden = false;            // captions not shown on this device
  let panelOpen = false;
  let askedKey = null;           // the question on screen: questionId of the run, or 'start:<questionId>'
  let answered = null;           // the question just answered: not again until the server has spoken
  let confirmDelete = null;

  // ---- ending it, or taking the agreement back, must not get lost ----
  /** One entry per wish and function, { type, key, ids, at, said, done }: sent, but the server has not
   *  answered yet. The connection to it can be down while the call itself goes on. `ids` are the runs
   *  that were meant; the server leaves a newer run of the same function alone. */
  const pending = new Map();
  let insisting = null;
  const RETRY_MS = 3000, GIVE_UP_MS = 15000;
  const now = (key, type) => [
    ...state.runs.filter((r) => r.key === key && (type === 'audio-stop' || r.agreed)).map((r) => r.id),
    ...(type === 'audio-stop' ? [] : state.past.filter((x) => x.key === key).flatMap((x) => x.ids))];
  const stands = (x) => now(x.key, x.type).some((id) => x.ids.includes(id));
  function insist(type, key) {
    const x = { type, key, ids: now(key, type), at: Date.now(), said: false, done: false };
    pending.set(`${type} ${key}`, x);
    ctx.send({ type, key, ids: x.ids });
    if (!insisting) insisting = setInterval(retry, RETRY_MS);
  }
  function retry() {
    for (const [slot, x] of pending) {
      if (stands(x) && !over) {
        ctx.send({ type: x.type, key: x.key, ids: x.ids });
        if (!x.said) { x.said = true; ctx.note(t('Das ist noch nicht angekommen. Wir versuchen es weiter.')); }
      } else if (x.type === 'audio-stop' || x.done) pending.delete(slot);
      else if (Date.now() - x.at > GIVE_UP_MS) { pending.delete(slot); ctx.note(t('Es kam keine Bestätigung, dass alles gelöscht wurde.')); }
    }
    if (!pending.size) { clearInterval(insisting); insisting = null; }
  }

  // ---- what stands in the page ----
  const lines = el('div', { className: 'ca-lines' });
  // Not announced: a screen reader would talk over the person whose words these are.
  lines.setAttribute('aria-hidden', 'true');
  const pills = el('div', { className: 'ca-pills' });
  const panel = el('div', { className: 'credreq-panel card ca-panel', hidden: true });
  const dock = el('div', { className: 'ca-dock' }, lines, pills);
  const modal = el('div', { className: 'cred-modal', hidden: true });
  document.body.append(dock, panel, modal);
  // A tile in full screen covers the page; the captions belong on top of it.
  document.addEventListener('fullscreenchange', () => { (document.fullscreenElement || document.body).append(dock, panel, modal); });
  document.addEventListener('click', (e) => {
    // The path, not contains(): the button tapped may already have been replaced by render().
    const path = e.composedPath();
    if (panelOpen && !path.includes(panel) && !path.includes(pills)) { panelOpen = false; confirmDelete = null; render(); }
  });

  /** A module's own words, in the language of the page if it has them. */
  const words = (r) => (r.i18n && r.i18n[ctx.locale()]) || { label: t(r.label), text: r.text };
  const languageName = (code) => {
    try {
      const n = new Intl.DisplayNames([ctx.locale()], { type: 'language' }).of(code);
      return n.charAt(0).toLocaleUpperCase(ctx.locale()) + n.slice(1);
    } catch { return code; }
  };
  function languageSelect(languages, chosen, onChange) {
    const sel = el('select', { className: 'ca-language' });
    sel.append(el('option', { value: '', textContent: t('Nicht übersetzen') }));
    for (const l of [...languages].sort((a, b) => languageName(a).localeCompare(languageName(b), ctx.locale()))) sel.append(el('option', { value: l, textContent: languageName(l) }));
    sel.value = languages.includes(chosen) ? chosen : '';
    if (onChange) sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }
  /** Somebody whose page is not in German most likely wants to read along in their language. */
  const suggested = (languages) => state.language || (ctx.locale() !== 'de' && languages.includes(ctx.locale()) ? ctx.locale() : '');

  // ---- the question ----
  /** The text belongs to the question: with other words it is another one. */
  const questionId = (r) => `${r.key} ${r.version}`;
  /** `r` is a run somebody proposed, or a function this person is about to propose (`starting`,
   *  with the language they picked for it at the top of the call, if they did). */
  function ask(r, starting, picked) {
    const id = (starting ? 'start:' : '') + questionId(r);
    if (askedKey === id) return;
    askedKey = id;
    const w = words(r);
    const title = el('h2', { id: 'ca-title', textContent: w.label });
    const who = starting ? '' : r.state === 'asking'
      ? t('{name} möchte das einschalten.', { name: ctx.peerName(r.by) })
      : t('Das läuft in diesem Gespräch. Es macht Pause, bis du geantwortet hast.');
    const name = r.keeps ? el('input', { type: 'text', maxLength: 60, value: ctx.myName() || '', autocomplete: 'name' }) : null;
    const language = r.languages && r.languages.length ? languageSelect(r.languages, picked ?? suggested(r.languages)) : null;
    const yes = el('button', { type: 'button', textContent: starting ? t('Zustimmen und die anderen fragen') : t('Ich stimme zu') });
    const no = el('button', { type: 'button', className: 'ghost', textContent: starting ? t('Abbrechen') : t('Ich stimme nicht zu') });
    const answer = (ok) => {
      closeQuestion();
      answered = id;
      if (ok) {
        ctx.audioContext(); // still inside the tap: a browser starts no audio on its own
        if (language) ctx.send({ type: 'audio-language', language: language.value });
        ctx.send({ type: starting ? 'audio-start' : 'audio-consent', key: r.key, version: r.version, ok: true, ...(name ? { name: name.value.trim() } : {}) });
      } else if (!starting) ctx.send({ type: 'audio-consent', key: r.key, ok: false });
      render();
    };
    yes.addEventListener('click', () => answer(true));
    no.addEventListener('click', () => answer(false));
    const dialog = el('div', { className: 'cred-dialog card ca-dialog' },
      title,
      who ? el('p', { className: 'ca-who', textContent: who }) : null,
      el('p', { textContent: w.text }),
      el('p', { className: 'hint', textContent: t('Dafür geht euer Ton zusätzlich an den Server dieses Dienstes. Solange es läuft, ist das Gespräch deshalb nicht mehr Ende-zu-Ende verschlüsselt. Ist dein Mikrofon stumm, wird von dir nichts übertragen.') }),
      el('p', { className: 'hint', textContent: r.keeps
        ? t('Es beginnt erst, wenn alle zugestimmt haben. Jeder kann es jederzeit für alle beenden oder, solange das Gespräch läuft, die Einwilligung zurückziehen – dann wird alles gelöscht.')
        : t('Es beginnt erst, wenn alle zugestimmt haben. Jeder kann es jederzeit für alle beenden.') }),
      name ? el('label', { className: 'ca-field' }, el('span', { textContent: t('Dein Name darin') }), name) : null,
      language ? el('label', { className: 'ca-field' }, el('span', { textContent: t('Für mich übersetzen in') }), language) : null,
      el('div', { className: 'row cred-actions' }, yes, no));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'ca-title');
    modal.replaceChildren(dialog);
    modal.hidden = false;
    // Not on "yes": Enter on a dialog that just popped up must not agree to anything.
    title.tabIndex = -1;
    title.focus();
  }
  function closeQuestion() { askedKey = null; modal.hidden = true; modal.replaceChildren(); }

  // ---- the microphone ----
  let node = null;
  let source = null;
  let sourceTrack = null;
  let loading = false;
  function connectMic() {
    const stream = ctx.stream();
    const track = stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
    if (track === sourceTrack) return;
    if (source) { try { source.disconnect(); } catch { /* already gone */ } source = null; }
    sourceTrack = track;
    if (track && node) { source = node.context.createMediaStreamSource(new MediaStream([track])); source.connect(node); }
  }
  let watch = null;
  /** The browser can hold the audio back until somebody touches the page (a reload) or take it away
   *  (a phone call): nothing would be sent, and nobody would know. Any tap resumes it (app.js). */
  let heldSince = 0;
  let heldSaid = false;
  function checkRunning() {
    if (!node || node.context.state === 'running') { heldSince = 0; heldSaid = false; return; }
    if (!heldSince) { heldSince = Date.now(); ctx.audioContext(); return; }
    if (heldSaid || Date.now() - heldSince < 1500) return;
    heldSaid = true;
    ctx.note(t('Dein Mikrofon ist dafür noch nicht an. Tippe einmal auf die Seite, sonst fehlt, was du sagst.'));
  }
  async function startMic() {
    if (node || loading) return;
    const ac = ctx.audioContext();
    if (!ac || !ac.audioWorklet) return;
    loading = true;
    try {
      await ac.audioWorklet.addModule(new URL('call-audio-worklet.js', import.meta.url));
      if (!wanted()) return;
      node = new AudioWorkletNode(ac, 'speech-capture', { numberOfOutputs: 1 });
      node.port.onmessage = (e) => { if (wanted() && !ctx.muted()) ctx.sendAudio(e.data); };
      // Its output is silence; a node that leads nowhere is not run by every browser.
      node.connect(ac.destination);
      connectMic();
      // Another microphone, a call that gets its microphone late: the track changes.
      watch = setInterval(() => { connectMic(); checkRunning(); }, 500);
    } catch (e) {
      console.warn('call audio:', e && e.message);
      ctx.note(t('Dein Mikrofon ließ sich dafür nicht öffnen. Was du sagst, fehlt.'));
    } finally { loading = false; }
  }
  function stopMic() {
    clearInterval(watch); watch = null; heldSince = 0; heldSaid = false;
    if (source) { try { source.disconnect(); } catch { /* already gone */ } }
    if (node) { node.port.onmessage = null; try { node.disconnect(); } catch { /* already gone */ } }
    node = source = sourceTrack = null;
  }
  const wanted = () => !over && state.runs.some((r) => r.state === 'running' && r.agreed);

  // ---- captions ----
  const shown = new Map(); // `${key}/${from}/${line}` → { text, translation, from, at }
  function caption(m) {
    if (over) return;
    const id = `${m.key}/${m.from}/${m.line}`;
    const c = shown.get(id) || { from: m.from };
    if (m.text !== undefined) c.text = m.text;
    if (m.translation !== undefined) c.translation = m.language === state.language ? m.translation : undefined;
    if (c.text === undefined) return;
    c.at = Date.now();
    shown.set(id, c);
    renderLines();
  }
  function renderLines() {
    const now = Date.now();
    for (const [id, c] of shown) if (now - c.at > LINE_MS) shown.delete(id);
    while (shown.size > (window.innerWidth < 600 ? 2 : MAX_LINES)) shown.delete(shown.keys().next().value);
    lines.replaceChildren(...(hidden || over ? [] : [...shown.values()].map((c) => {
      const p = el('p', {},
        el('strong', { textContent: (c.from === ctx.myPeerId() ? t('Ich') : ctx.peerName(c.from)) + ': ' }),
        el('span', { textContent: c.translation || c.text, dir: 'auto' }));
      if (c.translation) p.lang = state.language;
      return p;
    })));
  }
  setInterval(() => { if (shown.size) renderLines(); }, 1000);

  // ---- what runs ----
  const label = (r) => ({
    asking: t('{name}: warte auf Zustimmung …', { name: words(r).label }),
    starting: t('{name}: startet …', { name: words(r).label }),
    paused: t('{name}: Pause', { name: words(r).label }),
    running: t('{name}: an', { name: words(r).label }),
  })[r.state];
  function render() {
    const running = state.runs;
    // One question at a time; the one on screen goes when it is no longer asked.
    const open = running.find((r) => !r.agreed && questionId(r) !== answered);
    const start = askedKey && askedKey.startsWith('start:') ? askedKey.slice(6).split(' ')[0] : null;
    if (askedKey && !start && !running.some((r) => questionId(r) === askedKey && !r.agreed)) closeQuestion();
    if (start && running.some((r) => r.key === start)) closeQuestion();
    if (open && !askedKey && !over) ask(open, false);

    const pill = (text, cls, onClick) => {
      const b = el('button', { type: 'button', className: `ca-pill ${cls}` }, el('span', { className: 'aktion-punkt' }), el('span', { textContent: text }));
      b.addEventListener('click', onClick);
      return b;
    };
    const toggle = () => { panelOpen = !panelOpen; confirmDelete = null; render(); };
    const items = running.filter((r) => r.agreed).map((r) => pill(label(r), `is-${r.state}`, toggle));
    // Over, but something remains to open.
    if (!items.length && (state.links.length || state.past.length)) items.push(pill(state.links.length ? linkLabel(state.links[0]) : words({ ...state.past[0], text: '' }).label, 'is-link', toggle));
    pills.replaceChildren(...(over ? [] : items));
    if (!running.length) { shown.clear(); renderLines(); }
    if (!items.length || over) panelOpen = false;
    panel.hidden = !panelOpen;
    if (panelOpen) renderPanel(running);
    renderTop();
    if (wanted()) startMic(); else stopMic();
  }
  const button = (text, onClick, cls = '') => {
    const b = el('button', { type: 'button', className: `credreq-item ${cls}`, textContent: text });
    b.addEventListener('click', onClick);
    return b;
  };
  const closeMenus = () => { panelOpen = false; for (const e of entries.values()) e.menu?.close(); };
  const takeBack = (key) => button(confirmDelete === key ? t('Wirklich alles löschen? Noch einmal tippen.') : t('Einwilligung zurückziehen und alles löschen'), () => {
    if (confirmDelete !== key) { confirmDelete = key; render(); return; }
    confirmDelete = null;
    closeMenus();
    insist('audio-withdraw', key);
    render();
  }, 'ca-danger');
  /** What somebody who agreed can do about a run; `languages` is how they choose theirs. */
  function runItems(r, languages) {
    const kids = [];
    if (r.state === 'asking' || r.state === 'paused') {
      kids.push(el('p', { className: 'hint', textContent: t('Es fehlt noch die Zustimmung von: {names}', { names: r.waiting.map(ctx.peerName).join(', ') }) }));
    }
    if (r.languages.length) {
      kids.push(...languages);
      kids.push(button(hidden ? t('Bei mir wieder anzeigen') : t('Bei mir ausblenden'), () => { hidden = !hidden; renderLines(); render(); }));
    }
    kids.push(...links(r.key));
    kids.push(button(t('Für alle beenden'), () => { closeMenus(); insist('audio-stop', r.key); render(); }));
    if (r.keeps && (r.state !== 'asking' || state.past.some((x) => x.key === r.key))) kids.push(takeBack(r.key));
    return kids;
  }
  function renderPanel(running) {
    const kids = [];
    for (const r of running.filter((x) => x.agreed)) {
      kids.push(el('p', { className: 'aktion-gruppe', textContent: words(r).label }));
      kids.push(...runItems(r, r.languages.length ? [el('label', { className: 'ca-field' }, el('span', { textContent: t('Für mich übersetzen in') }),
        languageSelect(r.languages, state.language, (l) => ctx.send({ type: 'audio-language', language: l })))] : []));
    }
    // Over, but there is something to open or to take back until the call ends.
    const agreed = new Set(running.filter((x) => x.agreed).map((x) => x.key));
    for (const x of state.past.filter((x) => !agreed.has(x.key))) {
      kids.push(el('p', { className: 'aktion-gruppe', textContent: words({ ...x, text: '' }).label }), ...links(x.key), takeBack(x.key));
    }
    kids.push(...state.links.filter((l) => !agreed.has(l.key) && !state.past.some((x) => x.key === l.key)).flatMap((l) => links(l.key)));
    panel.replaceChildren(...kids);
  }

  // ---- at the top of the call ----
  /** key → { box, btn, menu, sig }: the functions that ask to stand there as well (`atTop`), so that
   *  nobody has to look for them under "Aktionen". One that is not running starts from there with
   *  the same question to everybody. */
  const entries = new Map();
  const CHEVRON = '<svg class="top-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  /** What a language calls itself: whoever needs it may not read the page's language. */
  const ownName = (code) => { try { return new Intl.DisplayNames([code], { type: 'language' }).of(code); } catch { return ''; } };
  /** Every language as a button of its own, the one in use ticked. */
  function languageItems(languages, chosen, onPick) {
    const names = languages.map((l) => [l, languageName(l)]).sort((a, b) => a[1].localeCompare(b[1], ctx.locale()));
    return [el('p', { className: 'aktion-gruppe', textContent: t('Für mich übersetzen in') }),
      ...[['', t('Nicht übersetzen')], ...names].map(([l, name]) => {
        const b = button(name, () => onPick(l), 'ca-pick');
        const own = l && ownName(l);
        if (own && own.toLowerCase() !== name.toLowerCase()) b.append(el('span', { className: 'ca-own', lang: l, dir: 'auto', textContent: own }));
        if (chosen !== null) b.setAttribute('aria-pressed', String(l === chosen));
        return b;
      })];
  }
  function renderTop() {
    if (!ctx.top) return;
    const startable = new Set(ctx.startable().map((f) => f.key));
    const wantedKeys = new Set();
    for (const f of ctx.offers()) {
      const r = state.runs.find((x) => x.key === f.key && x.agreed);
      if (f.atTop !== true || over || !(r || startable.has(f.key))) continue;
      wantedKeys.add(f.key);
      // Rebuilt only when something changed: a rebuild would take the focus out of an open menu.
      const sig = JSON.stringify([ctx.locale(), f, r, state.language, hidden, confirmDelete === f.key, state.links, r?.waiting?.map(ctx.peerName), state.past.some((x) => x.key === f.key)]);
      let e = entries.get(f.key);
      if (e && e.sig === sig) continue;
      const hasMenu = !!r || f.languages?.length > 0;
      if (!e || !!e.menu !== hasMenu) {
        const box = el('div', { className: 'top-entry' });
        const btn = el('button', { type: 'button', className: 'top-btn' });
        const n = { box, btn, fn: f };
        box.append(btn);
        if (hasMenu) {
          n.list = el('div', { className: 'top-menu', hidden: true });
          box.append(n.list);
          n.menu = ctx.dropdown(btn, n.list, (open) => { if (!open && confirmDelete === f.key) { confirmDelete = null; render(); } });
        } else btn.addEventListener('click', () => start(entries.get(f.key).fn));
        if (e) e.box.replaceWith(box); else ctx.top.append(box);
        const old = e;
        entries.set(f.key, e = n);
        old?.menu?.close();
      }
      e.sig = sig; e.fn = f;
      const own = r && r.state === 'running' && r.languages.length && state.language;
      e.btn.replaceChildren(...(r ? [el('span', { className: 'aktion-punkt' })] : []),
        el('span', { className: 'top-btn-text', textContent: own ? `${words(r).label}: ${languageName(state.language)}` : r ? label(r) : words(f).label }));
      e.btn.className = `top-btn${r ? ` is-on is-${r.state}` : ''}`;
      if (!hasMenu) continue;
      e.btn.insertAdjacentHTML('beforeend', CHEVRON);
      const at = e.list.contains(document.activeElement) ? [...e.list.children].indexOf(document.activeElement) : -1;
      e.list.replaceChildren(...(r
        ? runItems(r, r.languages.length ? languageItems(r.languages, state.language, (l) => { e.menu.close(); ctx.send({ type: 'audio-language', language: l }); }) : [])
        : languageItems(f.languages, null, (l) => { e.menu.close(); start(e.fn, l); })));
      if (at >= 0) (e.list.children[Math.min(at, e.list.children.length - 1)] || e.btn).focus();
    }
    for (const [key, e] of entries) if (!wantedKeys.has(key)) { e.box.remove(); entries.delete(key); e.menu?.close(); }
    // In the order they are offered, whichever came back last; one in its place is not touched.
    [...wantedKeys].forEach((key, i) => { const { box } = entries.get(key); if (ctx.top.children[i] !== box) ctx.top.insertBefore(box, ctx.top.children[i] || null); });
    ctx.top.hidden = !entries.size;
  }
  const start = (fn, language) => { closeQuestion(); ask({ ...fn, state: 'asking' }, true, language); };

  const linkLabel = (l) => (l.i18n && l.i18n[ctx.locale()]) || t(l.label);
  /** Pages a module gave this person. The key is in the fragment and stays in the browser. */
  function links(key) {
    return state.links.filter((l) => (key ? l.key === key : true)).map((l) => {
      const a = el('a', { className: 'credreq-item ca-link', target: '_blank', rel: 'noopener', textContent: linkLabel(l) });
      a.href = ctx.apiUrl(String(l.path).replace(/^\/+/, ''));
      return a;
    });
  }

  const REASON = {
    declined: (r) => (r.self ? t('{label}: Du hast nicht zugestimmt.', r) : r.by ? t('{label}: {name} hat nicht zugestimmt.', r) : t('{label} ist beendet.', r)),
    timeout: (r) => t('{label}: Nicht alle haben geantwortet.', r),
    stopped: (r) => (r.self ? t('{label}: von dir beendet.', r) : r.by ? t('{label}: von {name} beendet.', r) : t('{label} ist beendet.', r)),
    withdrawn: (r) => t('{label}: Eine Einwilligung wurde zurückgezogen, alles wurde gelöscht.', r),
    failed: (r) => t('{label} ist gerade nicht möglich.', r),
    ended: (r) => t('{label} ist beendet.', r),
  };
  const ERROR = {
    'declined-before': () => t('Das wurde gerade abgelehnt. Frag in einem Moment noch einmal.'),
    'not-supported': (m) => t('Nicht möglich: Die Seite von {names} kann das nicht. Hilft oft: neu laden.', { names: (m.peers || []).map((p) => (p === ctx.myPeerId() ? t('Ich') : ctx.peerName(p))).join(', ') }),
    'too-many-languages': () => t('Mehr Sprachen gleichzeitig gehen in diesem Gespräch nicht.'),
    changed: () => t('Der Text dazu hat sich gerade geändert. Bitte lies ihn noch einmal.'),
    'not-deleted': () => t('Das Löschen hat nicht geklappt. Bitte versuch es noch einmal.'),
    unavailable: () => t('Das ist gerade nicht möglich.'),
  };

  return {
    /** Offer to start a function (from the "Aktionen" panel). */
    start: (fn) => start(fn),
    /** What can be started, or is offered, changed. */
    renderTop,
    active: () => state.runs.map((r) => r.key),
    label: (fn) => words(fn).label,
    onState(m) { answered = null; state = { runs: m.runs || [], language: m.language || '', links: m.links || [], past: m.past || [] }; render(); },
    onCaption: caption,
    onEnded(m) {
      // Confirmed — unless a run that was meant still stands; retry() looks at that.
      const x = pending.get(`audio-withdraw ${m.key}`);
      if (x && m.reason === 'withdrawn') x.done = true;
      const self = !!m.by && m.by === ctx.myPeerId();
      const name = m.by && !self ? ctx.peerName(m.by) : '';
      ctx.note(REASON[m.reason] ? REASON[m.reason]({ label: words({ ...m, text: '' }).label, name, by: m.by, self }) : '');
    },
    onError(m) {
      if (m.code === 'changed') ctx.refreshOffers();
      if (m.code === 'not-deleted') pending.delete(`audio-withdraw ${m.key}`);
      ctx.note((ERROR[m.code] || ERROR.unavailable)(m));
    },
    /** The call is over. What this person was given to open stays on the page. */
    callEnded(box) {
      over = true;
      closeQuestion();
      render();
      renderLines();
      const l = links();
      if (box) { box.replaceChildren(...l); box.hidden = !l.length; }
    },
  };
}
