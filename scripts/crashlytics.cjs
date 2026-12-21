#!/usr/bin/env node
// Crashlytics data for crash-kit.
//
// Reuses the firebase-tools library (same code the Firebase MCP server runs) and the existing
// `firebase login`. Unlike the MCP tools, it keeps every thread of an ANR/crash event: raw data
// goes to disk, and a compact dossier.md is printed for the agent.
//
//   node crashlytics.cjs parse <link|issueId> [--project DIR]
//   node crashlytics.cjs fetch <link|issueId> [--app APP_ID] [--events 5] [--days 30] [--project DIR]
//   node crashlytics.cjs top [--app APP_ID] [--type ANR|FATAL|NON_FATAL|crash] [--days 7 | --time <link time=>]
//                            [--n 20] [--version "1.0.7 (35)"] [--signal SIGNAL_REGRESSED] [--project DIR] [--json] [--out FILE]
//                            [--by-version [--rank active|all]]
//   node crashlytics.cjs note <issueId> --app APP_ID --text "..."
// <issueId> may be a 6+ char prefix of an id already stored under .crash-kit/.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const DAY = 24 * 3600 * 1000;
const TIME_WORDS = {
  'last-sixty-minutes': 1,
  'last-twenty-four-hours': 1,
  'last-seven-days': 7,
  'last-thirty-days': 30,
  'last-ninety-days': 89,
};
const TYPE_WORDS = { crash: 'FATAL', crashes: 'FATAL', fatal: 'FATAL', 'non-fatal': 'NON_FATAL', nonfatal: 'NON_FATAL', anr: 'ANR', anrs: 'ANR' };

// ---------- args / fs helpers ----------

const VALUED = new Set(['project', 'app', 'events', 'days', 'time', 'n', 'type', 'version', 'signal', 'text', 'out', 'rank']);
const BOOLEAN = new Set(['json', 'by-version']);

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const [key, inline] = a.slice(2).split(/=(.*)/s);
    if (BOOLEAN.has(key)) out.flags[key] = true;
    else if (VALUED.has(key)) {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`--${key} needs a value`);
      out.flags[key] = v;
    } else throw new Error(`unknown flag --${key}`);
  }
  return out;
}

function numberFlag(flags, key, def) {
  if (flags[key] === undefined) return def;
  const n = Number(flags[key]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${key} must be a positive number`);
  return n;
}

function errorTypes(text) {
  return String(text)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      const up = t.toUpperCase();
      const v = ['FATAL', 'NON_FATAL', 'ANR'].includes(up) ? up : TYPE_WORDS[t.toLowerCase()];
      if (!v) throw new Error(`unknown type ${t} (use ANR, FATAL, NON_FATAL, crash)`);
      return v;
    });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function projectRoot(dir) {
  const r = cp.spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : path.resolve(dir);
}

// Compares "15.39.0" or display names such as "1.1.0 (35)" by their numbers.
function cmpVersion(a, b) {
  const pa = (String(a).match(/\d+/g) || []).map(Number);
  const pb = (String(b).match(/\d+/g) || []).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function isoDaysAgo(days) {
  return new Date(Date.now() - days * DAY).toISOString();
}

// ---------- firebase-tools library ----------

// Every usable firebase-tools copy, newest first. CRASH_KIT_FIREBASE_TOOLS (one dir, or a
// path-delimiter-separated list) pins the candidates to exactly those dirs, in that order.
function findFirebaseTools() {
  const pinned = process.env.CRASH_KIT_FIREBASE_TOOLS;
  const dirs = pinned ? pinned.split(path.delimiter).filter(Boolean) : [];
  if (!pinned) {
    const npx = path.join(os.homedir(), '.npm', '_npx');
    for (const d of fs.existsSync(npx) ? fs.readdirSync(npx) : []) dirs.push(path.join(npx, d, 'node_modules', 'firebase-tools'));
    const g = cp.spawnSync('npm', ['root', '-g'], { encoding: 'utf8' });
    if (g.status === 0) dirs.push(path.join(g.stdout.trim(), 'firebase-tools'));
  }
  const found = dirs
    .map((dir) => ({ dir, version: readJson(path.join(dir, 'package.json'), {}).version }))
    .filter((c) => c.version && fs.existsSync(path.join(c.dir, 'lib', 'crashlytics', 'events.js')));
  if (!pinned) found.sort((a, b) => cmpVersion(b.version, a.version));
  return found;
}

// firebase-tools 15.39+ bills Crashlytics calls to the app's own project (x-goog-user-project),
// so a project without the Crashlytics API enabled gets 403 there while older copies still work.
const API_DISABLED = /has not been used in project|is disabled/i;

function apiDisabledError(e, tried) {
  const num = (String(e.message).match(/project (\d+)/) || [])[1];
  const link = `https://console.developers.google.com/apis/api/firebasecrashlytics.googleapis.com/overview${num ? '?project=' + num : ''}`;
  return new Error(
    `Crashlytics API is disabled for project ${num || '?'} with every firebase-tools copy tried (${tried.join(', ')}).\n` +
      `Enable it: ${link}\n` +
      'Or fall back to the Firebase MCP tools: crashlytics_get_report, crashlytics_list_events, crashlytics_batch_get_events, crashlytics_get_issue.',
  );
}

// Runs fn(lib) with the newest firebase-tools copy; on an "API disabled" 403 it retries with the next copy.
async function withLib(fn) {
  let found = findFirebaseTools();
  if (!found.length && !process.env.CRASH_KIT_FIREBASE_TOOLS) {
    cp.spawnSync('npx', ['-y', 'firebase-tools@latest', '--version'], { stdio: 'ignore', timeout: 300000 });
    found = findFirebaseTools();
  }
  if (!found.length) throw new Error('firebase-tools not found. Run: npx -y firebase-tools@latest --version');
  const tried = [];
  let loadError = null;
  let apiError = null;
  for (const ft of found) {
    let lib;
    try {
      lib = await loadLib(ft);
    } catch (e) {
      if (/Not logged in/.test(e.message)) throw e;
      loadError = e;
      continue;
    }
    tried.push(ft.version);
    try {
      return await fn(lib);
    } catch (e) {
      if (!API_DISABLED.test(e.message || '')) throw e;
      apiError = e;
      console.error(`firebase-tools ${ft.version}: Crashlytics API disabled for this project; trying the next copy if any.`);
    }
  }
  throw apiError ? apiDisabledError(apiError, tried) : loadError;
}

async function loadLib(ft) {
  const lib = path.join(ft.dir, 'lib');
  const need = (m) => {
    try {
      return require(path.join(lib, m));
    } catch (e) {
      throw new Error(`firebase-tools ${ft.version}: cannot load ${m} (${e.message}). Internal API changed; fall back to the Firebase MCP tools.`);
    }
  };
  const auth = need('auth');
  const account = auth.getGlobalDefaultAccount();
  if (!account) throw new Error('Not logged in to Firebase. Ask the user to run in their terminal: ! npx -y firebase-tools@latest login');
  await need('requireAuth').requireAuth({ user: account.user, tokens: account.tokens });
  let apps = null;
  try {
    apps = require(path.join(lib, 'management', 'apps'));
  } catch {}
  return {
    version: ft.version,
    account: account.user.email,
    events: need('crashlytics/events'),
    issues: need('crashlytics/issues'),
    reports: need('crashlytics/reports'),
    notes: need('crashlytics/notes'),
    apps,
  };
}

// The Crashlytics API returns sporadic "Internal error" / 5xx answers; retry those twice.
async function withRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const transient = /internal error|\b50[0-4]\b|unavailable|ETIMEDOUT|ECONNRESET|socket hang up/i.test(e.message || '');
      if (!transient || attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}

// ---------- link / app resolution ----------

function parseLink(input) {
  const s = String(input || '').trim();
  if (/^[0-9a-f]{32}$/i.test(s)) return { issueId: s.toLowerCase(), eventId: null, variantId: null, time: null, versions: [], types: [] };
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Not a Crashlytics link or 32-hex issue id: ${s}`);
  }
  const m = u.pathname.match(/\/project\/([^/]+)\/crashlytics\/app\/([^/]+)(?:\/issues\/([0-9a-f]{32}))?/i);
  if (!m) throw new Error(`Unrecognized Crashlytics URL path: ${u.pathname}`);
  const app = decodeURIComponent(m[2]);
  const out = { projectId: m[1], issueId: m[3] ? m[3].toLowerCase() : null };
  if (/^\d+:\d+:(android|ios|web):[0-9a-f]+$/i.test(app)) out.appId = app;
  else if (app.includes(':')) {
    const i = app.indexOf(':');
    out.platform = app.slice(0, i);
    out.package = app.slice(i + 1);
  } else out.package = app;
  const q = u.searchParams;
  out.eventId = q.get('sessionEventKey') || null;
  out.variantId = q.get('subIssues') || q.get('variant') || null;
  out.time = q.get('time') || null;
  out.versions = q.getAll('versions').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  out.types = (q.get('types') || q.get('type') || '')
    .split(',')
    .map((t) => TYPE_WORDS[t.trim().toLowerCase()])
    .filter(Boolean);
  return out;
}

// The API rejects windows that start 90 or more days ago, so every branch is clamped to 89.
function timeWindow(time, defaultDays) {
  const now = new Date().toISOString();
  const minStart = Date.now() - 89 * DAY;
  const custom = time && time.match(/^(\d{12,}):(\d{12,})$/);
  if (custom) {
    const start = Math.max(+custom[1], minStart);
    const end = Math.max(+custom[2], start + 1000);
    return { start: new Date(start).toISOString(), end: new Date(Math.min(end, Date.now())).toISOString() };
  }
  const rel = time && time.match(/^(\d+)([dh])$/);
  const days = (time && TIME_WORDS[time]) || (rel ? (rel[2] === 'd' ? +rel[1] : +rel[1] / 24) : defaultDays);
  return { start: isoDaysAgo(Math.min(days, 89)), end: now };
}

function googleServicesApps(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!['build', 'node_modules', '.gradle'].includes(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
      } else if (e.name === 'google-services.json') {
        const j = readJson(path.join(dir, e.name), null);
        for (const c of j?.client || []) {
          found.push({
            file: path.relative(root, path.join(dir, e.name)),
            projectId: j.project_info?.project_id,
            appId: c.client_info?.mobilesdk_app_id,
            package: c.client_info?.android_client_info?.package_name,
          });
        }
      }
    }
  };
  walk(root, 0);
  return found;
}

async function resolveApp(link, flags, root, lib) {
  if (flags.app) return { appId: flags.app, package: link.package || null, via: '--app' };
  if (link.appId) return { appId: link.appId, package: link.package || null, via: 'link' };
  const local = googleServicesApps(root);
  let hits = local.filter((a) => (!link.package || a.package === link.package) && (!link.projectId || a.projectId === link.projectId));
  if (hits.length > 1) {
    const nonDebug = hits.filter((a) => !/[\\/]src[\\/](debug|dev)/i.test(a.file));
    if (nonDebug.length) hits = nonDebug;
  }
  const ids = [...new Set(hits.map((h) => h.appId))];
  if (ids.length === 1) return { appId: ids[0], package: hits[0].package, via: hits[0].file };
  if (link.projectId && link.package && lib?.apps?.listFirebaseApps) {
    const apps = await lib.apps.listFirebaseApps(link.projectId, 'ANDROID');
    const a = apps.find((x) => x.packageName === link.package);
    if (a) return { appId: a.appId, package: a.packageName, via: 'firebase apps list' };
  }
  const known = local.map((a) => `${a.appId} ${a.package} (${a.projectId}, ${a.file})`).join('\n  ');
  throw new Error(`Cannot pick the Firebase app id. Pass --app <APP_ID>.${known ? '\nFound:\n  ' + known : ''}`);
}

// ---------- formatting ----------

const NOISE_THREADS = /^(Signal Catcher|perfetto_hprof_listener|ADB-JDWP Connection Control Thread|Jit thread pool.*|Profile Saver|ReferenceQueueDaemon|FinalizerDaemon|FinalizerWatchdogDaemon)$/;
const IDLE_TOP = /__ioctl|talkWithDriver|joinThreadPool|nativePollOnce|Object\.wait|LockSupport\.park|Unsafe\.park|epoll_wait|futex|Thread\.sleep|nativeWaitForSignal|SocketInputStream|socketRead|MessageQueue\.next|ReferenceQueue\.remove|Daemons\$|HeapTaskDaemon|ThreadPoolExecutor\.getTask|LinkedBlockingQueue\.take|DelayedWorkQueue\.take|SynchronousQueue|__epoll_pwait|__futex_wait|nativeRead|pollOnce/;

function stateOf(t) {
  return String(t.threadState || '').replace('THREAD_STATE_', '') || '?';
}

function frameLine(f) {
  const app = f.owner === 'DEVELOPER';
  const loc = f.file ? ` (${f.file}${f.line ? ':' + f.line : ''})` : f.library && !app ? ` [${f.library}]` : '';
  return `    at ${app ? '[APP] ' : ''}${f.symbol || f.address || '?'}${loc}${f.blamed ? '   <-- blamed' : ''}`;
}

function framesBlock(frames, max) {
  const lines = (frames || []).slice(0, max).map(frameLine);
  if ((frames || []).length > max) lines.push(`    ... ${frames.length - max} more frames (full dump on disk)`);
  return lines.join('\n');
}

function threadBlock(t, max) {
  const tags = [t.threadId != null ? `tid=${t.threadId}` : '', t.threadState ? stateOf(t) : '', t.crashed ? 'CRASHED' : '', t.blamed ? 'BLAMED' : '']
    .filter(Boolean)
    .join(' ');
  return `  "${t.name || t.threadId || '?'}" ${tags}\n${framesBlock(t.frames, max)}`;
}

function topSymbol(t) {
  return (t.frames || [])[0]?.symbol || '';
}

function hasAppFrame(t) {
  return (t.frames || []).some((f) => f.owner === 'DEVELOPER');
}

function revisionOf(e) {
  const m = String(e.buildStamp || '').match(/revision:\s*"([0-9a-f]{7,40})"/);
  return m ? m[1] : null;
}

function metaLine(e) {
  const parts = [
    e.eventTime,
    e.device?.displayName,
    e.operatingSystem?.displayName,
    `app ${e.version?.displayName || '?'}`,
    `process ${e.processState || '?'}`,
    revisionOf(e) ? `rev ${revisionOf(e).slice(0, 10)}` : null,
  ].filter(Boolean);
  const mem = e.memory && Object.keys(e.memory).length ? ` memory=${JSON.stringify(e.memory)}` : '';
  const sto = e.storage && Object.keys(e.storage).length ? ` storage=${JSON.stringify(e.storage)}` : '';
  return parts.join(' | ') + mem + sto;
}

function primaryThreads(e) {
  return (e.threads || []).filter((t) => t.crashed || t.blamed);
}

function signature(e) {
  const ex = (e.exceptions || [])[0];
  const frames = ex?.frames?.length ? ex.frames : primaryThreads(e)[0]?.frames || [];
  return frames
    .slice(0, 8)
    .map((f) => f.symbol)
    .join('|');
}

function eventDetail(e) {
  const out = [];
  const exs = e.exceptions || [];
  if (exs.length) {
    out.push('Exception chain:');
    exs.forEach((x, i) => {
      out.push(`  ${x.nested ? 'Caused by: ' : ''}${x.type || x.title || '?'}: ${x.exceptionMessage || x.subtitle || ''}`.trimEnd());
      out.push(framesBlock(x.frames, i === 0 ? 40 : 25));
    });
  }
  const threads = e.threads || [];
  const prim = primaryThreads(e);
  const main = threads.find((t) => t.name === 'main' || String(t.threadId) === '1');
  // For crashes the exception chain already shows the crashed thread's stack.
  const primToShow = exs.length ? [] : prim;
  if (primToShow.length) {
    out.push('Crashed/blamed thread:');
    for (const t of primToShow) out.push(threadBlock(t, 80));
  }
  if (main && !prim.includes(main)) {
    out.push('Main thread:');
    out.push(threadBlock(main, 50));
  }
  if (threads.length) {
    const rank = (t) => (stateOf(t) === 'BLOCKED' ? 0 : hasAppFrame(t) ? 1 : 2);
    const notable = threads
      .filter((t) => !prim.includes(t) && t !== main && !NOISE_THREADS.test(t.name || ''))
      .filter((t) => stateOf(t) === 'BLOCKED' || hasAppFrame(t) || (/RUNNABLE/.test(stateOf(t)) && !IDLE_TOP.test(topSymbol(t))))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, 8);
    if (notable.length) {
      out.push('Other notable threads (BLOCKED, app frames, or busy):');
      for (const t of notable) out.push(threadBlock(t, 15));
    }
    const hist = {};
    for (const t of threads) hist[stateOf(t)] = (hist[stateOf(t)] || 0) + 1;
    out.push(`Thread states (${threads.length} threads): ${Object.entries(hist).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  if (!exs.length && !threads.length) {
    out.push('NO STACK DATA: Crashlytics stored no threads/exceptions for this event (shown as "root cause unknown").');
    out.push('Use process state, breadcrumbs, distribution, Play Console ANR subject, and the static audit instead.');
  }
  const bc = e.breadcrumbs || [];
  if (bc.length) {
    out.push(`Breadcrumbs (last ${Math.min(bc.length, 15)} of ${bc.length}):`);
    for (const b of bc.slice(-15)) {
      const params = Object.entries(b.params || {}).map(([k, v]) => `${k}=${v}`).join(', ');
      out.push(`  [${b.eventTime}] ${b.title}${params ? ' {' + params + '}' : ''}`);
    }
  }
  const logs = e.logs || [];
  if (logs.length) {
    out.push(`Logs (last ${Math.min(logs.length, 30)} of ${logs.length}):`);
    for (const l of logs.slice(-30)) out.push(`  [${l.logTime}] ${l.message}`);
  }
  const keys = e.customKeys || {};
  if (Object.keys(keys).length) {
    out.push('Custom keys:');
    for (const [k, v] of Object.entries(keys).slice(0, 40)) out.push(`  ${k} = ${v}`);
  }
  return out.join('\n');
}

// Every exception, thread and frame of one event, for firebase-tools copies without events.toText.
function fullText(e) {
  const out = [metaLine(e)];
  for (const x of e.exceptions || []) {
    out.push(`${x.nested ? 'Caused by: ' : 'Exception: '}${x.type || x.title || '?'}: ${x.exceptionMessage || x.subtitle || ''}`.trimEnd());
    out.push(framesBlock(x.frames, Infinity));
  }
  for (const t of e.threads || []) out.push(threadBlock(t, Infinity));
  for (const b of e.breadcrumbs || []) out.push(`breadcrumb [${b.eventTime}] ${b.title} ${JSON.stringify(b.params || {})}`);
  for (const l of e.logs || []) out.push(`log [${l.logTime}] ${l.message}`);
  for (const [k, v] of Object.entries(e.customKeys || {})) out.push(`key ${k} = ${v}`);
  return out.join('\n') + '\n';
}

function eventBrief(e, firstSig) {
  if (!signature(e)) {
    const bc = (e.breadcrumbs || []).slice(-3);
    const lines = ['No stack data.'];
    for (const b of bc) {
      const gapMin = Math.round((Date.parse(e.eventTime) - Date.parse(b.eventTime)) / 60000);
      lines.push(`  breadcrumb ${gapMin} min before: ${b.title} ${JSON.stringify(b.params || {})}`);
    }
    return lines.join('\n');
  }
  const same = signature(e) === firstSig;
  const out = [`Same top frames as event 1: ${same ? 'yes' : 'NO'}`];
  if (!same) {
    const ex = (e.exceptions || [])[0];
    if (ex) out.push(`  ${ex.type}: ${ex.exceptionMessage || ''}\n${framesBlock(ex.frames, 12)}`);
    for (const t of primaryThreads(e)) out.push(threadBlock(t, 12));
  }
  const bc = e.breadcrumbs || [];
  if (bc.length) out.push(`Last breadcrumb: [${bc[bc.length - 1].eventTime}] ${bc[bc.length - 1].title} ${JSON.stringify(bc[bc.length - 1].params || {})}`);
  return out.join('\n');
}

function countBy(items, fn) {
  const m = {};
  for (const it of items) {
    const k = fn(it);
    if (k) m[k] = (m[k] || 0) + 1;
  }
  return Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} x${v}`)
    .join(', ');
}

function reportRows(rep) {
  return (rep?.groups || []).map((g) => {
    const m = g.metrics?.[0] || {};
    const dimKey = Object.keys(g).find((k) => k !== 'metrics' && g[k] && typeof g[k] === 'object');
    const d = (dimKey && g[dimKey]) || {};
    return { name: d.displayName || d.name || '?', events: +m.eventsCount || 0, users: +m.impactedUsersCount || 0 };
  });
}

function buildDossier(ctx) {
  const { issue, events, stats, notes, link, app, window, impact } = ctx;
  const L = [];
  L.push(`# Crashlytics dossier: ${issue.title || issue.id}`);
  L.push('');
  L.push(`- Issue: \`${issue.id}\` (${issue.errorType || '?'}) - ${issue.subtitle || ''}`);
  L.push(`- State: ${issue.state || '?'}; first seen ${issue.firstSeenVersion || '?'}, last seen ${issue.lastSeenVersion || '?'}`);
  if (issue.signals?.length) L.push(`- Signals: ${issue.signals.map((s) => s.signal || s).join(', ')}`);
  L.push(`- App: \`${app.appId}\`${app.package ? ' ' + app.package : ''}`);
  L.push(`- Console: ${issue.uri || '(none)'}`);
  if (impact) L.push(`- Impact (${window.start.slice(0, 10)}..${window.end.slice(0, 10)}): ${impact.events} events, ${impact.users} users`);
  L.push(`- Variants: ${(issue.variants || []).length}`);
  L.push('');
  L.push('## Distribution');
  L.push(`- Versions: ${stats.versions.map((r) => `${r.name} (${r.users}u/${r.events}e)`).join(', ') || 'n/a'}`);
  L.push(`- OS: ${stats.os.map((r) => `${r.name} (${r.users}u)`).join(', ') || 'n/a'}`);
  L.push(`- Devices: ${stats.devices.map((r) => `${r.name} (${r.users}u)`).join(', ') || 'n/a'}`);
  L.push(`- Process state (sampled ${events.length}): ${countBy(events, (e) => e.processState) || 'n/a'}`);
  L.push(`- Build revisions (sampled): ${countBy(events, (e) => revisionOf(e)?.slice(0, 10)) || 'n/a'}`);
  L.push(`- Blame frames (sampled): ${countBy(events, (e) => e.blameFrame?.symbol) || 'n/a'}`);
  if (notes.length) {
    L.push('');
    L.push('## Existing notes');
    for (const n of notes) L.push(`- ${n.createTime || ''} ${n.author || ''}: ${String(n.body || '').replace(/\n/g, ' ').slice(0, 400)}`);
  }
  if (link.eventId && link.eventError) L.push(`\nEvent from the link \`${link.eventId}\` could not be loaded (${link.eventError}); showing newest events.`);
  else if (link.eventId) L.push(`\nEvent from the link: \`${link.eventId}\` (shown as event 1).`);
  if (link.windowNote) L.push(`\n${link.windowNote}`);
  if (!events.length) L.push('\nNo events returned in the last 90 days.');
  const firstSig = events[0] ? signature(events[0]) : '';
  events.forEach((e, i) => {
    L.push('');
    L.push(`## Event ${i + 1}: \`${e.eventId || e.name}\``);
    L.push(metaLine(e));
    L.push('');
    L.push(i === 0 ? eventDetail(e) : eventBrief(e, firstSig));
  });
  L.push('');
  L.push('## Files');
  L.push('- `issue.json`, `stats.json`, `meta.json`');
  L.push('- `events/<eventId>.json` raw events; `events/<eventId>.txt` every thread, every frame (grep here)');
  return L.join('\n') + '\n';
}

// ---------- commands ----------

async function cmdParse(input, flags, root) {
  const link = parseLink(input);
  let app = null;
  try {
    app = await resolveApp(link, flags, root, null);
  } catch (e) {
    app = { error: e.message };
  }
  console.log(JSON.stringify({ ...link, resolvedApp: app }, null, 2));
}

// Expands a short hex prefix (6-31 chars) to the full 32-hex issue id seen in earlier kit artifacts.
function expandIssueId(input, root) {
  const s = String(input || '').trim();
  if (!/^[0-9a-f]{6,31}$/i.test(s)) return s;
  const prefix = s.toLowerCase();
  const found = new Set();
  const re = new RegExp(`\\b${prefix}[0-9a-f]{${32 - prefix.length}}\\b`, 'gi');
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'events' || e.name === 'baseline' || depth > 4) continue;
        if (/^[0-9a-f]{32}$/i.test(e.name) && e.name.toLowerCase().startsWith(prefix)) found.add(e.name.toLowerCase());
        walk(p, depth + 1);
      } else if (/\.(json|md)$/.test(e.name)) {
        try {
          if (fs.statSync(p).size > 2e6) continue;
          for (const m of fs.readFileSync(p, 'utf8').match(re) || []) found.add(m.toLowerCase());
        } catch {}
      }
    }
  };
  walk(path.join(root, '.crash-kit'), 0);
  if (found.size === 1) return [...found][0];
  if (found.size > 1) throw new Error(`Ambiguous issue id prefix ${s}: ${[...found].join(', ')}`);
  throw new Error(`Issue id prefix ${s} not found under .crash-kit/. Pass the full 32-hex id or a Crashlytics link.`);
}

async function cmdFetch(input, flags, root) {
  input = expandIssueId(input, root);
  if (!parseLink(input).issueId) throw new Error('This link has no issue id. Use `top` for issue lists.');
  return withLib((lib) => fetchIssue(lib, input, flags, root));
}

async function fetchIssue(lib, input, flags, root) {
  const link = parseLink(input);
  const app = await resolveApp(link, flags, root, lib);
  const n = Math.min(Math.round(numberFlag(flags, 'events', 5)), 20);
  const window = timeWindow(link.time, numberFlag(flags, 'days', 30));

  const issue = await withRetry(() => lib.issues.getIssue(app.appId, link.issueId));
  const filter = { issueId: link.issueId, intervalStartTime: window.start, intervalEndTime: window.end };
  if (link.variantId) filter.issueVariantId = link.variantId;
  if (link.versions.length) filter.versionDisplayNames = link.versions;

  const events = [];
  if (link.eventId) {
    try {
      // Older firebase-tools (before 15.39) has no normalizeEventResourceName.
      const name = lib.events.normalizeEventResourceName
        ? lib.events.normalizeEventResourceName(app.appId, link.eventId)
        : `projects/${app.appId.split(':')[1]}/apps/${app.appId}/events/${link.eventId}`;
      const got = (await withRetry(() => lib.events.batchGetEvents(app.appId, [name]))).events || [];
      if (!got.length) link.eventError = 'not found';
      events.push(...got);
    } catch (e) {
      link.eventError = e.message;
    }
  }
  // The API sometimes answers a short window with an internal error instead of an empty list,
  // so an error or no result falls back to the widest window.
  const listErrors = [];
  const tryList = async (f) => {
    try {
      return (await withRetry(() => lib.events.listEvents(app.appId, f, n))).events || [];
    } catch (e) {
      listErrors.push(e.message);
      return [];
    }
  };
  let listed = await tryList(filter);
  if (!listed.length) {
    const wide = { issueId: link.issueId, intervalStartTime: isoDaysAgo(89), intervalEndTime: new Date().toISOString() };
    listed = await tryList(wide);
    if (listed.length) link.windowNote = `No events (or an API error) in ${window.start.slice(0, 10)}..${window.end.slice(0, 10)}; events below come from the last 89 days without the link's version/variant filters.`;
  }
  if (!events.length && !listed.length && listErrors.length) throw new Error(`listing events failed: ${listErrors.join(' | ')}`);
  listed.sort((a, b) => Date.parse(b.eventTime) - Date.parse(a.eventTime));
  for (const e of listed) if (!events.some((x) => x.name === e.name)) events.push(e);
  events.splice(n);

  const repFilter = { issueId: link.issueId, intervalStartTime: window.start, intervalEndTime: window.end };
  const rep = async (name) => {
    try {
      return lib.reports.simplifyReport(await withRetry(() => lib.reports.getReport(name, app.appId, { ...repFilter }, 10)));
    } catch (e) {
      return { error: e.message };
    }
  };
  // topIssues rejects an issue filter, so read the issue's row from the unfiltered ranking.
  const topIssues = async () => {
    try {
      const f = { intervalStartTime: window.start, intervalEndTime: window.end };
      if (issue.errorType) f.issueErrorTypes = [issue.errorType];
      return lib.reports.simplifyReport(await withRetry(() => lib.reports.getReport('topIssues', app.appId, f, 100)));
    } catch (e) {
      return { error: e.message };
    }
  };
  const [vers, oses, devs, top] = await Promise.all([rep('topVersions'), rep('topOperatingSystems'), rep('topAndroidDevices'), topIssues()]);
  const stats = { versions: reportRows(vers), os: reportRows(oses), devices: reportRows(devs) };
  const tm = (top?.groups || []).find((g) => g.issue?.id === link.issueId)?.metrics?.[0];
  const impact = tm ? { events: +tm.eventsCount || 0, users: +tm.impactedUsersCount || 0 } : null;
  let notes = [];
  try {
    const r = await withRetry(() => lib.notes.listNotes(app.appId, link.issueId));
    notes = Array.isArray(r) ? r : r?.notes || [];
  } catch {}

  const dir = path.join(root, '.crash-kit', 'issues', link.issueId);
  fs.mkdirSync(path.join(dir, 'events'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'issue.json'), JSON.stringify(issue, null, 2));
  fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify({ window, impact, stats, raw: { vers, oses, devs } }, null, 2));
  for (const e of events) {
    const id = e.eventId || String(e.name).split('/').pop();
    fs.writeFileSync(path.join(dir, 'events', `${id}.json`), JSON.stringify(e, null, 2));
    // The .txt dump is only for grep; a formatter failure must not block meta.json and dossier.md.
    let text;
    try {
      text = typeof lib.events.toText === 'function' ? lib.events.toText([e], { full: true }) : fullText(e);
    } catch {
      text = fullText(e);
    }
    fs.writeFileSync(path.join(dir, 'events', `${id}.txt`), text);
  }
  const meta = {
    issueId: link.issueId,
    errorType: issue.errorType,
    appId: app.appId,
    package: app.package || events[0]?.bundleOrPackage || null,
    projectId: link.projectId || null,
    link: input,
    window,
    fetchedAt: new Date().toISOString(),
    firebaseTools: lib.version,
    account: lib.account,
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  const dossier = buildDossier({ issue, events, stats, notes, link, app, window, impact });
  fs.writeFileSync(path.join(dir, 'dossier.md'), dossier);

  console.log(`DOSSIER: ${path.join(dir, 'dossier.md')}`);
  console.log(`${issue.errorType} ${issue.id}: ${issue.title} | ${issue.subtitle || ''}`);
  console.log(`events saved: ${events.length}; threads per event: ${events.map((e) => (e.threads || []).length).join(',')}; dossier chars: ${dossier.length}`);
}

// The highest version that carries at least `share` of the crash users in the window. The newest
// build often has almost no users yet, so it is a poor stand-in for "the release users run".
function pickActiveVersion(versions, share = 0.05) {
  const highest = (list) => list.reduce((best, v) => (!best || cmpVersion(v.name, best.name) > 0 ? v : best), null);
  const total = versions.reduce((s, v) => s + v.users, 0);
  const big = versions.filter((v) => v.users > 0 && v.users >= total * share);
  return highest(big.length ? big : versions);
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function cmdTop(flags, root) {
  return withLib((lib) => listTop(lib, flags, root));
}

async function listTop(lib, flags, root) {
  const rank = flags.rank || 'active';
  if (!['active', 'all'].includes(rank)) throw new Error('--rank must be active or all');
  const byVersion = !!(flags['by-version'] || flags.rank);
  if (byVersion && flags.version) throw new Error('--by-version picks the active version itself; drop --version');
  const app = await resolveApp({}, flags, root, lib);
  const window = timeWindow(flags.time || null, numberFlag(flags, 'days', 7));
  const days = Math.round((Date.parse(window.end) - Date.parse(window.start)) / DAY);
  const filter = { intervalStartTime: window.start, intervalEndTime: window.end };
  if (flags.type) filter.issueErrorTypes = errorTypes(flags.type);
  if (flags.version) filter.versionDisplayNames = String(flags.version).split(',').map((v) => v.trim());
  if (flags.signal) filter.issueSignals = String(flags.signal).toUpperCase().split(',');
  const pageSize = Math.min(Math.round(numberFlag(flags, 'n', 20)), 100);
  const report = async (name, f, n) => lib.reports.simplifyReport(await withRetry(() => lib.reports.getReport(name, app.appId, f, n)));
  const toRow = (g) => {
    const m = g.metrics?.[0] || {};
    return {
      issueId: g.issue?.id,
      type: g.issue?.errorType,
      users: +m.impactedUsersCount || 0,
      events: +m.eventsCount || 0,
      title: g.issue?.title,
      subtitle: g.issue?.subtitle,
      totalUsers: +m.totalUsersCount || 0,
    };
  };
  // With --by-version the wider all-versions page is only a lookup for issues found on the active version.
  const all = ((await report('topIssues', filter, byVersion ? 100 : pageSize)).groups || []).map(toRow);
  const rows = all.slice(0, pageSize);
  const out = { appId: app.appId, days, filter, rows };

  if (byVersion) {
    const versions = reportRows(await report('topVersions', filter, 50))
      .filter((v) => v.users || v.events)
      .sort((a, b) => b.users - a.users);
    const active = pickActiveVersion(versions);
    const latest = versions.reduce((best, v) => (!best || cmpVersion(v.name, best.name) > 0 ? v : best), null);
    Object.assign(out, { activeVersion: active?.name || null, latestVersion: latest?.name || null, versions });
    const activeRows = active ? ((await report('topIssues', { ...filter, versionDisplayNames: [active.name] }, pageSize)).groups || []).map(toRow) : [];
    for (const r of activeRows) if (!rows.some((x) => x.issueId === r.issueId)) rows.push(all.find((x) => x.issueId === r.issueId) || { ...r, users: null, events: null });
    await mapLimit(rows, 5, async (r) => {
      try {
        // The report also lists versions with zero events for the issue; drop them.
        const v = reportRows(await report('topVersions', { ...filter, issueId: r.issueId }, 20)).filter((x) => x.users || x.events);
        r.versions = v.map((x) => ({ version: x.name, users: x.users, events: x.events }));
      } catch (e) {
        r.versions = null;
        r.versionsError = e.message;
      }
      if (r.users == null) {
        // Outside the all-versions page: estimate from the per-version rows.
        r.users = (r.versions || []).reduce((s, x) => s + x.users, 0);
        r.events = (r.versions || []).reduce((s, x) => s + x.events, 0);
      }
      const onActive = activeRows.find((x) => x.issueId === r.issueId);
      r.activeUsers = onActive ? onActive.users : r.versions?.find((x) => x.version === active?.name)?.users || 0;
      r.inActiveVersion = r.activeUsers > 0;
      r.onlyOlderVersions = !!(active && r.versions?.length && r.versions.every((x) => cmpVersion(x.version, active.name) < 0));
    });
    if (rank === 'active') rows.sort((a, b) => b.activeUsers - a.activeUsers || b.users - a.users);
  }

  let saved = null;
  if (flags.out) {
    saved = path.resolve(root, flags.out);
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, JSON.stringify(out, null, 2));
  }
  if (flags.json && !saved) return console.log(JSON.stringify(out, null, 2));
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '~' : s);
  console.log(`app ${app.appId}; last ${days} days; ${rows.length} issues${filter.issueErrorTypes ? ' type ' + filter.issueErrorTypes : ''}`);
  if (byVersion) {
    const total = out.versions.reduce((s, v) => s + v.users, 0);
    const act = out.versions.find((v) => v.name === out.activeVersion);
    const lat = out.versions.find((v) => v.name === out.latestVersion);
    console.log(`active version ${out.activeVersion || '?'}: ${act?.users || 0}u of ${total}u crash users${lat && lat !== act ? `; latest ${lat.name} has ${lat.users}u` : ''}`);
    console.log(`versions: ${out.versions.slice(0, 6).map((v) => `${v.name} ${v.users}u`).join(', ')}`);
    console.log('users column: on active version / all versions');
  }
  const oneType = filter.issueErrorTypes?.length === 1;
  const line = (r, i) => {
    const users = byVersion ? `${String(r.activeUsers).padStart(4)}/${String(r.users).padStart(4)}u` : `${String(r.users).padStart(4)}u`;
    const type = oneType ? '' : ` ${(r.type || '').padEnd(9)}`;
    console.log(`${String(i + 1).padStart(2)}. ${users} ${String(r.events).padStart(6)}e${type} ${r.issueId}  ${clip(`${r.title} | ${r.subtitle || ''}`, 60)}`);
  };
  // With --out the full list is on disk, so stdout stays short enough to be read in one go.
  const [mainMax, oldMax] = saved ? [Math.min(pageSize, 15), 5] : [pageSize, 10];
  const main = rows.filter((r) => !r.onlyOlderVersions);
  const old = rows.filter((r) => r.onlyOlderVersions);
  main.slice(0, mainMax).forEach(line);
  const more = Math.max(main.length - mainMax, 0) + Math.max(old.length - oldMax, 0);
  if (old.length) {
    console.log(`only on versions older than ${out.activeVersion} (${old.length}; check whether the code already fixed them):`);
    old.slice(0, oldMax).forEach(line);
  }
  if (more > 0) console.log(`${more} more rows in ${saved ? 'the saved JSON' : '--json'}`);
  if (saved) console.log(`saved: ${path.relative(root, saved) || saved}`);
}

async function cmdNote(issueId, flags, root) {
  if (!flags.text) throw new Error('--text is required');
  issueId = expandIssueId(issueId, root);
  return withLib(async (lib) => {
    const app = await resolveApp({}, flags, root, lib);
    const note = await lib.notes.createNote(app.appId, issueId, String(flags.text));
    console.log(`note created: ${note.name || JSON.stringify(note)}`);
  });
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const [cmd, arg] = a._;
  const root = projectRoot(a.flags.project || process.cwd());
  switch (cmd) {
    case 'parse':
      return cmdParse(arg, a.flags, root);
    case 'fetch':
      return cmdFetch(arg, a.flags, root);
    case 'top':
      return cmdTop(a.flags, root);
    case 'note':
      return cmdNote(arg, a.flags, root);
    default:
      console.log('usage: crashlytics.cjs parse|fetch|top|note (see header)');
      process.exitCode = 2;
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    if (process.env.CRASH_KIT_DEBUG) console.error(e.stack);
    process.exitCode = 1;
  });
}

module.exports = { parseLink, timeWindow, buildDossier, eventDetail, fullText, signature, errorTypes, parseArgs, pickActiveVersion, cmpVersion, expandIssueId };
