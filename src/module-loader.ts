// SPDX-FileCopyrightText: 2026 Kontrollfeld GmbH
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Load the modules this instance is configured with, and merge what they contribute.
 *
 *   EUDI_MODULES=./pro,@whosit/audit-trail
 *
 * Each entry is a directory or an installed package carrying a `whosit` manifest in its
 * package.json (see ./core/modules). The loader first reads ALL manifests — without running any
 * module code — and checks them: does each one fit this core (`coreApi`), does any claim a core
 * capability, do two claim the same id, feature or path. Only then are the modules imported and
 * their `register(defaults)` called. What comes back is layered over the Community defaults.
 *
 * A module is strictly ADDITIVE and the core never imports one: the core builds and runs
 * completely without any of them (`npm run check:licence-boundary`). Whether a module is open or
 * closed is a property of its repository and licence, not of this mechanism — the point of it is
 * that new functions can be built privately first and published later, one by one.
 *
 * `EUDI_PRO_MODULE` (the single module of the earlier design) still works and is treated as one
 * more entry of the list, so existing instances keep running unchanged.
 *
 * Failure policy: a module that is CONFIGURED but does not load, does not fit or conflicts is a
 * configuration error, not a reason to carry on without it. Whoever configures the audit-trail
 * module runs the instance with retention — continuing silently without it would drop that
 * obligation unnoticed, and the record would be missing exactly when it is needed. So: abort in
 * production, warn loudly and skip the module in development.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { communityRoomStore, noopVerificationSink } from './core/community';
import { ALL_FEATURE_IDS } from './core/features';
import { crossCheckManifests, parseManifest, type LoadedModule, type ModuleManifest } from './core/modules';
import type { Extensions, VerificationSink } from './core/ports';

/** The configured module list, in order, without duplicates. */
export function moduleSpecs(env: NodeJS.ProcessEnv = process.env): { specs: string[]; legacy: boolean } {
  const list = (env.EUDI_MODULES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const legacy = (env.EUDI_PRO_MODULE || '').trim();
  if (legacy) list.push(legacy);
  return { specs: [...new Set(list)], legacy: !!legacy };
}

/** Is this spec a filesystem path (as opposed to a package name)? */
function isPath(spec: string): boolean {
  return spec.startsWith('.') || path.isAbsolute(spec);
}

/** A path spec made absolute. Relative paths resolve against the WORKING DIRECTORY, not against
 *  this file — otherwise `./pro` would look inside `dist/pro` after compilation, which is not
 *  what anyone means when they write it into a .env. */
function absolute(spec: string): string {
  return path.resolve(process.cwd(), spec);
}

/**
 * What to import for a spec. A directory is resolved to the entry its package.json names
 * (`main`, default `index.js`) here rather than by Node: importing a directory works through
 * `require`, but not as an ES module, so it would depend on how the server happens to run
 * (compiled, or under tsx). Package names pass through to Node's resolution.
 */
export function importTarget(spec: string): string {
  if (!isPath(spec)) return spec;
  const abs = absolute(spec);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(abs, 'package.json'), 'utf8'));
    return path.join(abs, typeof pkg.main === 'string' ? pkg.main : 'index.js');
  }
  return abs;
}

/** The package.json that belongs to a spec: the directory's own, the nearest one above a file,
 *  or the installed package's. */
function findPackageJson(spec: string): string {
  if (isPath(spec)) {
    const target = absolute(spec);
    // Without this, a mistyped path would walk up to the core's own package.json and report a
    // missing manifest there — true, but pointing at the wrong place.
    if (!fs.existsSync(target)) throw new Error(`${target} does not exist`);
    if (fs.statSync(target).isDirectory()) {
      const own = path.join(target, 'package.json');
      if (!fs.existsSync(own)) throw new Error(`${target} has no package.json`);
      return own;
    }
    let dir = path.dirname(target);
    for (;;) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) return candidate;
      const up = path.dirname(dir);
      if (up === dir) throw new Error('no package.json found at or above this path');
      dir = up;
    }
  }
  // Resolve from the working directory, where the instance's node_modules live.
  const req = createRequire(path.join(process.cwd(), 'package.json'));
  try {
    return req.resolve(`${spec}/package.json`);
  } catch {
    // A package whose `exports` hide package.json: start from its entry point and walk up.
    let dir = path.dirname(req.resolve(spec));
    for (;;) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) return candidate;
      const up = path.dirname(dir);
      if (up === dir) throw new Error('package.json of the installed package not found');
      dir = up;
    }
  }
}

export interface ManifestRead {
  spec: string;
  manifest?: ModuleManifest;
  error?: string;
}

/**
 * Read and check every configured manifest WITHOUT running module code. Used at startup and by
 * `npm run modules`. A module whose manifest has a problem gets `error`; conflicts BETWEEN
 * modules are returned separately and mark the later module of each pair.
 */
export function readManifests(specs: string[]): { reads: ManifestRead[]; conflicts: string[] } {
  const reads: ManifestRead[] = specs.map((spec) => {
    try {
      const file = findPackageJson(spec);
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { spec, manifest: parseManifest(pkg, `module "${spec}"`, ALL_FEATURE_IDS) };
    } catch (e: any) {
      return { spec, error: e?.message || String(e) };
    }
  });
  // Check pairs in order, so that on a conflict the module listed FIRST is kept in development.
  const kept: ModuleManifest[] = [];
  const conflicts: string[] = [];
  for (const r of reads) {
    if (!r.manifest) continue;
    const problems = crossCheckManifests([...kept, r.manifest]);
    if (problems.length) {
      r.error = problems.join('; ');
      conflicts.push(...problems);
    } else {
      kept.push(r.manifest);
    }
  }
  return { reads, conflicts };
}

/** Production aborts, development carries on without the affected module. */
function configurationError(lines: string[]): void {
  const inProduction = (process.env.NODE_ENV || '').trim() === 'production';
  for (const l of lines) console.error(`[modules] ${l}`);
  if (inProduction) {
    console.error('[modules] Startup aborted: a configured module is missing, does not fit or conflicts.');
    console.error('[modules] Running without it could drop an obligation unnoticed (an audit trail, for');
    console.error('[modules] instance). Fix the module, or remove it from EUDI_MODULES / EUDI_PRO_MODULE');
    console.error('[modules] if this instance is meant to run without it. `npm run modules -- check` shows');
    console.error('[modules] the state without starting the server.');
    process.exit(1);
  }
  console.warn('[modules] Continuing without the affected module(s) — production would abort here.');
}

/** One sink per module that brings one; every record goes to all of them, and one failing sink
 *  does not keep the record from the others. Exported for the test. */
export function fanOut(sinks: Array<{ id: string; sink: VerificationSink }>): VerificationSink {
  if (sinks.length === 0) return noopVerificationSink;
  if (sinks.length === 1) return sinks[0].sink;
  return {
    async record(ev) {
      await Promise.all(sinks.map(async ({ id, sink }) => {
        try { await sink.record(ev); } catch (e: any) { console.warn(`[modules] ${id}: verification sink failed:`, e?.message || e); }
      }));
    },
  };
}

export async function loadExtensions(): Promise<Extensions> {
  const defaults: Extensions = {
    roomStore: communityRoomStore,
    verificationSink: noopVerificationSink,
    plugins: [],
    enabledFeatures: [],
    modules: [],
  };

  const { specs, legacy } = moduleSpecs();
  if (specs.length === 0) return defaults;
  if (legacy) console.log('[modules] EUDI_PRO_MODULE is read as one more entry of EUDI_MODULES — prefer the latter.');

  const { reads } = readManifests(specs);
  const failed = reads.filter((r) => r.error);
  if (failed.length) configurationError(failed.map((r) => `"${r.spec}" not loaded: ${r.error}`));

  const merged: Extensions = { ...defaults, plugins: [], enabledFeatures: [], signatureProviders: [], modules: [] };
  const sinks: Array<{ id: string; sink: VerificationSink }> = [];
  // Ports only one implementation can fill. Two modules filling the same one is a conflict that
  // the manifests cannot show, so it is caught here.
  const singleOwner = new Map<string, string>();
  const problems: string[] = [];

  for (const r of reads) {
    if (!r.manifest || r.error) continue;
    const m = r.manifest;
    let ext: Partial<Extensions> | undefined;
    try {
      const mod: any = await import(importTarget(r.spec));
      const reg = mod.register ?? mod.default?.register ?? mod.default ?? mod;
      ext = typeof reg === 'function' ? await reg(defaults) : reg;
    } catch (e: any) {
      problems.push(`"${r.spec}" (${m.id}) failed to load: ${e?.message || e}`);
      continue;
    }

    const clash = (['roomStore', 'qualifiedSigner', 'certificateIssuer', 'credentialCatalog'] as const)
      .filter((k) => ext?.[k] && singleOwner.has(k));
    if (clash.length) {
      problems.push(`"${m.id}" provides ${clash.join(', ')}, already provided by "${singleOwner.get(clash[0])}"`);
      continue;
    }
    if (ext?.roomStore) { merged.roomStore = ext.roomStore; singleOwner.set('roomStore', m.id); }
    if (ext?.qualifiedSigner) { merged.qualifiedSigner = ext.qualifiedSigner; singleOwner.set('qualifiedSigner', m.id); }
    if (ext?.certificateIssuer) { merged.certificateIssuer = ext.certificateIssuer; singleOwner.set('certificateIssuer', m.id); }
    if (typeof ext?.credentialCatalog === 'function') { merged.credentialCatalog = ext.credentialCatalog; singleOwner.set('credentialCatalog', m.id); }
    if (ext?.verificationSink) sinks.push({ id: m.id, sink: ext.verificationSink });
    merged.plugins.push(...(ext?.plugins ?? []));
    merged.signatureProviders!.push(...(ext?.signatureProviders ?? []));
    // Capabilities come from the manifest. A module that also returns `enabledFeatures` (the
    // earlier, code-only way) may only name what its manifest declares — otherwise the manifest
    // would not be the whole truth, and `npm run modules` would report less than is running.
    const declared = m.features.map((f) => f.id);
    const undeclared = (ext?.enabledFeatures ?? []).filter((id) => !declared.includes(id));
    if (undeclared.length) console.warn(`[modules] "${m.id}" enables undeclared features, ignored: ${undeclared.join(', ')}`);
    merged.enabledFeatures.push(...declared);

    const loaded: LoadedModule = { ...m, spec: r.spec, clientAssetsDir: ext?.clientAssetsDir, routes: typeof ext?.routes === 'function' ? ext.routes : undefined,
      actions: Array.isArray(ext?.actions) ? ext.actions.filter((a) => a && typeof a.id === 'string' && typeof a.choices === 'function' && typeof a.path === 'function') : undefined,
      hostSignIn: hostSignInLink(m.id, ext?.hostSignIn), afterCall: afterCallPage(m.id, ext?.afterCall),
      callAudio: callAudioFunctions(m.id, ext?.callAudio), startPanel: startPanel(m.id, ext?.startPanel) };
    // One page after a call: a second would stand under the first and ask the same person twice.
    const first = loaded.afterCall && merged.modules!.find((x) => x.afterCall);
    if (first) {
      console.warn(`[modules] "${m.id}": afterCall ignored — "${first.id}" already shows a page after the call`);
      loaded.afterCall = undefined;
    }
    // One panel at the start: the place is one column, and the page has to stay quick to read.
    const panelOf = loaded.startPanel && merged.modules!.find((x) => x.startPanel);
    if (panelOf) {
      console.warn(`[modules] "${m.id}": startPanel ignored — "${panelOf.id}" already adds to the start of a call`);
      loaded.startPanel = undefined;
    }
    merged.modules!.push(loaded);
    console.log(`[modules] loaded ${m.id}@${m.version} from "${r.spec}" — features: [${declared.join(', ') || 'none'}]`
      + (loaded.clientAssetsDir ? `, browser files under /modules/${m.id}/${m.clientAliases.map((a) => ` and /${a}/`).join('')}` : '')
      + (loaded.routes ? ', with routes' : '')
      + (loaded.actions?.length ? `, actions [${loaded.actions.map((a) => a.id).join(', ')}]` : '')
      + (loaded.hostSignIn ? `, host sign-in "${loaded.hostSignIn.label}"` : '')
      + (loaded.afterCall ? `, page after the call ${loaded.afterCall.path}` : '')
      + (loaded.startPanel ? `, content at the start ${loaded.startPanel.script}` : '')
      + (loaded.callAudio?.length ? `, hears the call for [${loaded.callAudio.map((f) => f.id).join(', ')}]` : ''));
  }

  if (problems.length) configurationError(problems);
  merged.verificationSink = fanOut(sinks);
  return merged;
}

/** A path on this instance, nothing that could lead elsewhere — the core links it from its own page. */
const localPath = (p: string) => /^\/[A-Za-z0-9._~\/-]*$/.test(p) && !p.startsWith('//') && !p.includes('..');

/** A module's page after the call (ports `AfterCallPage`), checked: a path on this instance. */
function afterCallPage(id: string, raw: unknown): import('./core/ports').AfterCallPage | undefined {
  if (raw === undefined) return undefined;
  const p = typeof (raw as { path?: unknown })?.path === 'string' ? (raw as { path: string }).path : '';
  if (!localPath(p)) {
    console.warn(`[modules] "${id}": afterCall ignored (a path on this instance expected)`);
    return undefined;
  }
  return { path: p };
}

/** A module's content at the start (ports `StartPanel`), checked: a script on this instance. */
function startPanel(id: string, raw: unknown): import('./core/ports').StartPanel | undefined {
  if (raw === undefined) return undefined;
  const s = typeof (raw as { script?: unknown })?.script === 'string' ? (raw as { script: string }).script : '';
  if (!localPath(s) || !/\.m?js$/.test(s)) {
    console.warn(`[modules] "${id}": startPanel ignored (the path of a script on this instance expected)`);
    return undefined;
  }
  return { script: s };
}

/** A module's functions that hear the call (ports `CallAudioFunction`), checked: without a name and
 *  a consent text there is nothing anybody could agree to. */
function callAudioFunctions(id: string, raw: unknown): import('./core/ports').CallAudioFunction[] | undefined {
  if (raw === undefined) return undefined;
  const ok = (Array.isArray(raw) ? raw : []).filter((f) => f && typeof f.id === 'string' && /^[a-z0-9-]{1,40}$/.test(f.id)
    && typeof f.label === 'string' && f.label.trim() && f.label.length <= 40
    && (typeof f.consent === 'function' || (typeof f.consent === 'string' && f.consent.trim()))
    && typeof f.keeps === 'boolean' && typeof f.open === 'function');
  if (!Array.isArray(raw) || ok.length !== raw.length) {
    console.warn(`[modules] "${id}": callAudio partly or wholly ignored (id, label of at most 40 characters, consent, keeps and open expected)`);
  }
  return ok.length ? ok : undefined;
}

/**
 * A module's host sign-in link, checked: a short label and a path on this instance — the core
 * links it from its own page, so it must not lead elsewhere. Anything else is dropped with a warning.
 */
function hostSignInLink(id: string, raw: unknown): import('./core/ports').HostSignInLink | undefined {
  if (raw === undefined) return undefined;
  const r = raw as { label?: unknown; path?: unknown; manageLabel?: unknown; hint?: unknown; offer?: unknown; deviceMark?: unknown };
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const label = text(r?.label);
  const manage = text(r?.manageLabel);
  const p = typeof r?.path === 'string' ? r.path : '';
  if (!label || label.length > 40 || manage.length > 40 || !localPath(p)) {
    console.warn(`[modules] "${id}": hostSignIn ignored (a label of at most 40 characters and a path on this instance expected)`);
    return undefined;
  }
  const out: import('./core/ports').HostSignInLink = { label, path: p, ...(manage ? { manageLabel: manage } : {}) };
  // The optional parts are dropped one by one when malformed: the link itself still works.
  const hint = text(r?.hint);
  if (hint && hint.length <= 200) out.hint = hint;
  else if (hint) console.warn(`[modules] "${id}": hostSignIn.hint ignored (at most 200 characters)`);
  const o = r?.offer as { text?: unknown; label?: unknown } | undefined;
  if (o !== undefined) {
    const ot = text(o?.text), ol = text(o?.label);
    if (ot && ol && ot.length <= 120 && ol.length <= 40) out.offer = { text: ot, label: ol };
    else console.warn(`[modules] "${id}": hostSignIn.offer ignored (a text of at most 120 and a label of at most 40 characters expected)`);
  }
  const mark = text(r?.deviceMark);
  if (mark && /^whosit-[a-z0-9-]{1,40}$/.test(mark)) out.deviceMark = mark;
  else if (mark) console.warn(`[modules] "${id}": hostSignIn.deviceMark ignored (a key "whosit-…" of lowercase letters, digits and dashes expected)`);
  return out;
}
