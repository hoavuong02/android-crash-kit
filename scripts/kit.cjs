#!/usr/bin/env node
// crash-kit dependency manager.
//
//   node kit.cjs check [--json] [--offline] [--project DIR]
//   node kit.cjs install <depId...> [--project DIR]
//   node kit.cjs workspace [--project DIR]          add .crash-kit/ to .git/info/exclude
//   node kit.cjs uninstall [--project DIR | --all] [--self] [--purge]
//   node kit.cjs ledger
//   node kit.cjs baseline [--force] [--project DIR]  record dirty files before crash-kit:fix edits anything
//   node kit.cjs ship-plan [--project DIR]           split fix changes from earlier changes for staging
//
// Rules:
// - Dependencies are installed at *local* scope of the project, only when asked.
// - Everything the kit creates is recorded in the ledger; uninstall removes only ledger items.
// - A dependency that already exists (any scope, any name) is reused and never touched.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const https = require('https');

const KIT_ROOT = path.resolve(__dirname, '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'deps.json'), 'utf8'));
const KIT_PLUGIN_ID = 'crash-kit@tevo-crash-kit';
const KIT_MARKETPLACE = 'tevo-crash-kit';
const HOME = os.homedir();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR ? path.join(CONFIG_DIR, '.claude.json') : path.join(HOME, '.claude.json');
const STATE_DIR = process.env.CRASH_KIT_STATE_DIR || path.join(CONFIG_DIR, 'crash-kit');
const LEDGER_FILE = path.join(STATE_DIR, 'ledger.json');
const RC_FILES = ['.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile'].map((f) => path.join(HOME, f));

// ---------- small helpers ----------

const FLAGS = { project: 'value', json: 'bool', offline: 'bool', all: 'bool', self: 'bool', purge: 'bool', force: 'bool' };

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const [key, inline] = a.slice(2).split(/=(.*)/s);
    if (!FLAGS[key]) throw new Error(`unknown flag --${key}`);
    if (FLAGS[key] === 'bool') out.flags[key] = true;
    else {
      const v = inline !== undefined ? inline : argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`--${key} needs a value`);
      out.flags[key] = v;
    }
  }
  return out;
}

function sh(cmd, argv, opts = {}) {
  const r = cp.spawnSync(cmd, argv, {
    encoding: 'utf8',
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env || {}) },
    timeout: opts.timeout || 300000,
  });
  return {
    ok: r.status === 0,
    out: (r.stdout || '').trim(),
    err: ((r.stderr || '').trim() || (r.error ? r.error.message : '')).slice(0, 2000),
  };
}

function expandHome(p) {
  return p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p;
}

function which(bin, extraDirs = []) {
  const dirs = [...extraDirs.map(expandHome), ...(process.env.PATH || '').split(path.delimiter)];
  for (const d of dirs) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function projectRoot(dir) {
  const r = sh('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
  return r.ok ? r.out : path.resolve(dir);
}

function versionOf(text) {
  const m = String(text || '').match(/(\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : null;
}

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function httpsJson(url, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'crash-kit', Accept: 'application/json' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpsJson(res.headers.location, timeoutMs));
      }
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(body) : null);
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
      res.on('close', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => req.destroy());
  });
}

async function latestVersion(dep) {
  const l = dep.latest || {};
  if (l.npm) return (await httpsJson(`https://registry.npmjs.org/${l.npm}/latest`))?.version || null;
  if (l.githubPluginJson) {
    const j = await httpsJson(`https://raw.githubusercontent.com/${l.githubPluginJson}/HEAD/.claude-plugin/plugin.json`);
    return j?.version || null;
  }
  if (l.githubRelease) {
    const j = await httpsJson(`https://api.github.com/repos/${l.githubRelease}/releases/latest`);
    return j?.tag_name ? j.tag_name.replace(l.tagPrefix || '', '').replace(/^v/, '') : null;
  }
  return null;
}

// ---------- ledger ----------

function loadLedger() {
  if (!fs.existsSync(LEDGER_FILE)) return { version: 1, global: [], projects: {} };
  let l;
  try {
    l = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  } catch (e) {
    // Never start over: an empty ledger would orphan every earlier install.
    throw new Error(`ledger ${LEDGER_FILE} is unreadable (${e.message}). Fix or move it; refusing to overwrite.`);
  }
  l.global ||= [];
  l.projects ||= {};
  return l;
}

function saveLedger(ledger) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${LEDGER_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  fs.renameSync(tmp, LEDGER_FILE);
}

// Re-reads the ledger right before each write so a concurrent kit run's records survive.
function updateLedger(fn) {
  const l = loadLedger();
  fn(l);
  saveLedger(l);
  return l;
}

// Must run before the first change in a project: remembers what existed so uninstall
// deletes only files the kit created.
function snapshotProject(root) {
  return {
    setupAt: new Date().toISOString(),
    hadClaudeDir: fs.existsSync(path.join(root, '.claude')),
    hadSettingsLocal: fs.existsSync(path.join(root, '.claude', 'settings.local.json')),
    items: [],
  };
}

function record(root, item, snapshot) {
  updateLedger((l) => {
    const p = (l.projects[root] ||= snapshot || snapshotProject(root));
    p.items.push({ ...item, at: new Date().toISOString() });
  });
}

// ---------- environment snapshot ----------

// Listing failures must stop the caller: an empty list would make the kit "own" or remove
// things that belong to the user.
function claudeJson(args, cwd) {
  const r = sh('claude', args, { cwd });
  if (!r.ok) throw new Error(`claude ${args.join(' ')} failed: ${r.err || r.out}`);
  try {
    return JSON.parse(r.out);
  } catch {
    throw new Error(`claude ${args.join(' ')} returned non-JSON output`);
  }
}

function listAllPlugins(root) {
  return claudeJson(['plugin', 'list', '--json'], root);
}

function listPlugins(root) {
  // User scope plus entries that belong to this project.
  return listAllPlugins(root).filter((p) => p.scope === 'user' || (p.projectPath && path.resolve(p.projectPath) === root));
}

function listMarketplaces(root) {
  return claudeJson(['plugin', 'marketplace', 'list', '--json'], root);
}

function listMcpServers(root, plugins) {
  const servers = [];
  const cj = readJson(CLAUDE_JSON, {});
  for (const [name, cfg] of Object.entries(cj.mcpServers || {})) servers.push({ name, scope: 'user', cfg });
  for (const [name, cfg] of Object.entries(cj.projects?.[root]?.mcpServers || {})) servers.push({ name, scope: 'local', cfg });
  const pj = readJson(path.join(root, '.mcp.json'), {});
  for (const [name, cfg] of Object.entries(pj.mcpServers || {})) servers.push({ name, scope: 'project', cfg });
  for (const p of plugins) {
    if (!p.enabled) continue;
    for (const [name, cfg] of Object.entries(p.mcpServers || {})) servers.push({ name, scope: `plugin:${p.id}`, cfg });
  }
  return servers;
}

function mcpText(cfg) {
  return [cfg.command, ...(cfg.args || []), cfg.url].filter(Boolean).join(' ');
}

function findSkill(root, name) {
  for (const base of [path.join(root, '.claude', 'skills'), path.join(CONFIG_DIR, 'skills')]) {
    if (fs.existsSync(path.join(base, name, 'SKILL.md'))) return path.join(base, name);
  }
  return null;
}

function androidHome(root) {
  if (process.env.ANDROID_HOME) return process.env.ANDROID_HOME;
  if (process.env.ANDROID_SDK_ROOT) return process.env.ANDROID_SDK_ROOT;
  try {
    const m = fs.readFileSync(path.join(root, 'local.properties'), 'utf8').match(/^sdk\.dir=(.+)$/m);
    if (m) return m[1].trim();
  } catch {}
  for (const p of [path.join(HOME, 'Android', 'Sdk'), path.join(HOME, 'Library', 'Android', 'sdk')]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function gather(root) {
  const plugins = listPlugins(root);
  return {
    root,
    plugins,
    marketplaces: listMarketplaces(root),
    mcp: listMcpServers(root, plugins),
    ledger: loadLedger(),
  };
}

// ---------- detection ----------

function ownedItem(ctx, depId) {
  const local = (ctx.ledger.projects[ctx.root]?.items || []).find((i) => i.dep === depId && i.kind !== 'marketplace');
  return local || ctx.ledger.global.find((g) => g.dep === depId);
}

function detect(dep, ctx) {
  const owned = ownedItem(ctx, dep.id);
  const res = (status, where, version, extra = {}) => ({
    status,
    where,
    version: version || null,
    source: status === 'missing' ? null : owned && owned.where === where ? 'kit' : 'external',
    ...extra,
  });

  if (dep.kind === 'plugin') {
    const hits = ctx.plugins.filter((p) => p.id.startsWith(dep.detect.pluginPrefix));
    const on = hits.find((p) => p.enabled);
    if (on) return res('ok', `plugin:${on.id}:${on.scope}`, on.version);
    for (const s of ctx.mcp) {
      if (dep.detect.mcpMatch && dep.detect.mcpMatch.every((m) => mcpText(s.cfg).includes(m))) {
        return res('ok', `mcp:${s.scope}:${s.name}`, versionOf(mcpText(s.cfg)));
      }
    }
    for (const sk of dep.detect.skills || []) {
      const p = findSkill(ctx.root, sk);
      if (p) return res('ok', `skill:${p}`, null);
    }
    if (hits.length) return res('disabled', `plugin:${hits[0].id}:${hits[0].scope}`, hits[0].version);
    return res('missing');
  }

  if (dep.kind === 'mcp') {
    const s = ctx.mcp.find((x) => dep.detect.mcpMatch.every((m) => mcpText(x.cfg).includes(m)));
    if (s) return res('ok', `mcp:${s.scope}:${s.name}`, versionOf(mcpText(s.cfg)) || 'unpinned');
    return res('missing');
  }

  if (dep.kind === 'cli') {
    const bin = which(dep.binary, dep.extraPaths || []);
    if (!bin) return res('missing');
    const v = sh(bin, dep.versionArgs || ['--version'], { timeout: 30000 });
    return res('ok', `cli:${bin}`, versionOf(v.out + ' ' + v.err));
  }
  return res('missing');
}

function checkTools(root) {
  const out = [];
  const node = process.versions.node;
  out.push({ id: 'node', status: 'ok', detail: `v${node}` });

  const ah = androidHome(root);
  const adb = which('adb', ah ? [path.join(ah, 'platform-tools')] : []);
  if (adb) {
    const d = sh(adb, ['devices', '-l'], { timeout: 20000 });
    const devices = d.out.split('\n').slice(1).filter((l) => /\sdevice\s/.test(l + ' '));
    out.push({ id: 'adb', status: 'ok', detail: `${adb}; devices: ${devices.length ? devices.map((l) => l.replace(/\s+/g, ' ')).join(' | ') : 'none'}` });
  } else out.push({ id: 'adb', status: 'missing', detail: 'Install Android SDK platform-tools or set ANDROID_HOME' });

  const java = which('java');
  out.push({ id: 'java', status: java ? 'ok' : 'missing', detail: java || 'needed for Gradle builds and Maestro' });

  const fb = readJson(path.join(HOME, '.config', 'configstore', 'firebase-tools.json'), {});
  out.push({
    id: 'firebase-login',
    status: fb.user?.email && fb.tokens ? 'ok' : 'missing',
    detail: fb.user?.email ? `logged in as ${fb.user.email}` : 'run: npx -y firebase-tools@latest login',
  });

  out.push({ id: 'android-home', status: ah ? 'ok' : 'missing', detail: ah || 'set ANDROID_HOME' });
  return out;
}

function firebaseApps(root) {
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
        if (['build', 'node_modules', '.git', '.gradle', 'intermediates'].includes(e.name) || e.name.startsWith('.')) continue;
        walk(path.join(dir, e.name), depth + 1);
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

function gitExcludeFile(root) {
  const r = sh('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root });
  return r.ok ? path.resolve(root, r.out) : null;
}

function isIgnored(root, rel) {
  return sh('git', ['check-ignore', '-q', rel], { cwd: root }).ok;
}

// ---------- commands ----------

async function cmdCheck(root, flags) {
  const ctx = gather(root);
  const deps = [];
  const latest = flags.offline ? {} : Object.fromEntries(await Promise.all(MANIFEST.deps.map(async (d) => [d.id, await latestVersion(d)])));
  for (const dep of MANIFEST.deps) {
    const d = detect(dep, ctx);
    const l = latest[dep.id] || null;
    const outdated = !!(l && d.version && versionOf(d.version) && cmpVersion(versionOf(d.version), l) < 0);
    deps.push({ id: dep.id, title: dep.title, required: dep.required, purpose: dep.purpose, ...d, latest: l, outdated });
  }
  const tools = checkTools(root);
  const ws = {
    artifactsDir: path.join(root, '.crash-kit'),
    ignored: isIgnored(root, '.crash-kit/probe'),
  };
  const report = {
    project: root,
    ready: deps.every((d) => !d.required || d.status === 'ok') && tools.every((t) => t.status === 'ok' || t.id === 'java'),
    deps,
    tools,
    workspace: ws,
    firebaseApps: firebaseApps(root),
    ledger: LEDGER_FILE,
  };
  if (flags.json) return console.log(JSON.stringify(report, null, 2));

  console.log(`Project: ${root}`);
  console.log(`Ready:   ${report.ready ? 'yes' : 'NO'}\n`);
  for (const d of deps) {
    const v = d.version ? (/^\d/.test(d.version) ? ` v${d.version}` : ` ${d.version}`) : '';
    const l = d.latest ? ` (latest ${d.latest}${d.outdated ? ', OUTDATED' : ''})` : '';
    console.log(`${d.status.padEnd(8)} ${d.required ? 'required' : 'optional'} ${d.id.padEnd(15)} ${d.where || ''}${v}${l}${d.source ? ' [' + d.source + ']' : ''}`);
  }
  console.log('');
  for (const t of tools) console.log(`${t.status.padEnd(8)} tool     ${t.id.padEnd(15)} ${t.detail}`);
  console.log(`\nArtifacts: ${ws.artifactsDir} (${ws.ignored ? 'git-ignored' : 'NOT git-ignored'})`);
  for (const a of report.firebaseApps) console.log(`Firebase app: ${a.appId} ${a.package} (${a.projectId}, ${a.file})`);
}

async function cmdInstall(root, ids) {
  if (!ids.length) throw new Error('usage: kit.cjs install <depId...>');
  const unknown = ids.filter((id) => !MANIFEST.deps.some((d) => d.id === id));
  if (unknown.length) throw new Error(`unknown dep id: ${unknown.join(', ')}`);

  // Manifest order already lists prerequisites first (maestro-cli before maestro-mcp).
  const wanted = MANIFEST.deps.filter((d) => ids.includes(d.id) || MANIFEST.deps.some((x) => ids.includes(x.id) && (x.requires || []).includes(d.id)));
  let restartNeeded = false;
  const snapshot = snapshotProject(root);
  try {
    for (const dep of wanted) {
      const ctx = gather(root);
      const d = detect(dep, ctx);
      if (d.status === 'ok') {
        console.log(`skip   ${dep.id}: already available (${d.where}) [${d.source}]`);
        continue;
      }
      if (d.status === 'disabled') {
        console.log(`skip   ${dep.id}: installed but disabled (${d.where}). Not touching it; enable it yourself if wanted.`);
        continue;
      }
      if (dep.kind === 'plugin') {
        installPlugin(root, dep, ctx, snapshot);
        restartNeeded = true;
      } else if (dep.kind === 'mcp') {
        await installMcp(root, dep, ctx, snapshot);
        restartNeeded = true;
      } else if (dep.kind === 'cli') {
        installCli(dep);
      }
    }
  } finally {
    if (restartNeeded) console.log('\nRESTART_REQUIRED: start a new Claude Code session in this project to load new plugins/MCP servers.');
  }
}

function installPlugin(root, dep, ctx, snapshot) {
  // Marketplaces are global once added. Declare our own local copy unless the user already had it,
  // so another project's uninstall can't pull it out from under this one.
  const mk = dep.marketplace.name;
  const visible = ctx.marketplaces.some((m) => m.name === mk);
  const kitShared = Object.values(ctx.ledger.projects).some((p) => p.items.some((i) => i.kind === 'marketplace' && i.name === mk));
  const declaredHere = (ctx.ledger.projects[root]?.items || []).some((i) => i.kind === 'marketplace' && i.name === mk);
  if ((!visible || kitShared) && !declaredHere) {
    const r = sh('claude', ['plugin', 'marketplace', 'add', dep.marketplace.source, '--scope', 'local'], { cwd: root });
    if (!r.ok) throw new Error(`marketplace add ${dep.marketplace.source} failed: ${r.err || r.out}`);
    record(root, { dep: dep.id, kind: 'marketplace', name: mk, scope: 'local' }, snapshot);
    console.log(`added  marketplace ${mk} (local)`);
  }
  const r = sh('claude', ['plugin', 'install', dep.plugin, '--scope', 'local'], { cwd: root });
  if (!r.ok) throw new Error(`plugin install ${dep.plugin} failed: ${r.err || r.out}`);
  const p = listPlugins(root).find((x) => x.id === dep.plugin && x.scope === 'local');
  record(root, { dep: dep.id, kind: 'plugin', name: dep.plugin, scope: 'local', version: p?.version, where: `plugin:${dep.plugin}:local` }, snapshot);
  console.log(`added  plugin ${dep.plugin}${p?.version ? ' v' + p.version : ''} (local)`);
}

async function installMcp(root, dep, ctx, snapshot) {
  const name = ctx.mcp.some((s) => s.name === dep.name) ? `crash-kit-${dep.name}` : dep.name;
  const version = dep.npm ? (await latestVersion(dep)) || 'latest' : null;
  const maestroBin = which('maestro', ['~/.maestro/bin']);
  if (dep.command.includes('{maestroBin}') && !maestroBin) throw new Error('maestro CLI not found; install maestro-cli first');
  const fill = (v) => v.replace('{version}', version).replace('{androidHome}', androidHome(root) || '').replace('{maestroBin}', maestroBin);
  // An empty value (e.g. SDK not found) would override a working environment, so leave it out.
  const envArgs = Object.entries(dep.env || {})
    .map(([k, v]) => [k, fill(v)])
    .filter(([, v]) => v)
    .flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const r = sh('claude', ['mcp', 'add', name, '--scope', 'local', ...envArgs, '--', fill(dep.command), ...dep.args.map(fill)], { cwd: root });
  if (!r.ok) throw new Error(`mcp add ${name} failed: ${r.err || r.out}`);
  record(root, { dep: dep.id, kind: 'mcp', name, scope: 'local', version, where: `mcp:local:${name}` }, snapshot);
  console.log(`added  mcp ${name}${version ? ' ' + dep.npm + '@' + version : ''} (local)`);
}

function installCli(dep) {
  const installDir = expandHome(dep.installDir);
  const dirExisted = fs.existsSync(installDir);
  const entriesBefore = dirExisted ? fs.readdirSync(installDir) : [];
  const rcBefore = Object.fromEntries(RC_FILES.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null]));
  const r = sh('bash', ['-c', dep.install], { timeout: 600000 });

  // Record what changed even when the installer failed halfway, so uninstall can clean it.
  const rcAdded = {};
  for (const f of RC_FILES) {
    const now = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (now === null || now === rcBefore[f]) continue;
    const old = new Set((rcBefore[f] || '').split('\n'));
    rcAdded[f] = { created: rcBefore[f] === null, lines: now.split('\n').filter((l) => l.trim() && !old.has(l)) };
  }
  const createdEntries = fs.existsSync(installDir) ? fs.readdirSync(installDir).filter((e) => !entriesBefore.includes(e)) : [];
  const bin = which(dep.binary, dep.extraPaths || []);
  updateLedger((l) =>
    l.global.push({
      dep: dep.id,
      kind: 'cli',
      installDir,
      dirExisted,
      createdEntries,
      rcAdded,
      bin,
      where: `cli:${bin}`,
      failed: !r.ok,
      at: new Date().toISOString(),
    }),
  );
  if (!r.ok) throw new Error(`${dep.id} install failed (partial changes recorded for uninstall): ${r.err || r.out}`);
  console.log(`added  ${dep.id} at ${bin || installDir}`);
}

function cmdWorkspace(root) {
  if (isIgnored(root, '.crash-kit/probe')) return console.log('.crash-kit/ already git-ignored');
  const file = gitExcludeFile(root);
  if (!file) return console.log('not a git repo; nothing to do');
  const snapshot = snapshotProject(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + '.crash-kit/\n');
  record(root, { dep: 'workspace', kind: 'git-exclude', file, line: '.crash-kit/' }, snapshot);
  console.log(`added  ".crash-kit/" to ${file}`);
}

function stripLocalMarketplace(root, name, why) {
  const f = path.join(root, '.claude', 'settings.local.json');
  const j = readJson(f, null);
  if (j?.extraKnownMarketplaces?.[name]) {
    delete j.extraKnownMarketplaces[name];
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
  }
  return { ok: true, note: `kept globally (${why}), removed local declaration` };
}

function removeMarketplace(root, item, ledger) {
  // Removing a marketplace uninstalls every plugin from it in every project, so only the last user
  // removes it, and any doubt keeps it.
  const otherKitProjects = Object.entries(ledger.projects).some(
    ([r, p]) => r !== root && p.items.some((i) => i.kind === 'marketplace' && i.name === item.name),
  );
  if (otherKitProjects) return stripLocalMarketplace(root, item.name, 'other kit projects use it');
  let all;
  try {
    all = listAllPlugins(root);
  } catch (e) {
    return stripLocalMarketplace(root, item.name, `could not list plugins: ${e.message}`);
  }
  const kitOwned = (p) =>
    Object.entries(ledger.projects).some(([r, lp]) =>
      lp.items.some((i) => i.kind === 'plugin' && i.name === p.id && p.scope === 'local' && p.projectPath && path.resolve(p.projectPath) === r),
    );
  const foreign = all.filter((p) => p.id.endsWith(`@${item.name}`) && !kitOwned(p));
  if (foreign.length) return stripLocalMarketplace(root, item.name, `used by ${foreign.map((p) => `${p.id}:${p.scope}`).join(', ')}`);
  const res = sh('claude', ['plugin', 'marketplace', 'remove', item.name, '--scope', 'local'], { cwd: root });
  if (res.ok || !/not declared in local settings/i.test(`${res.err} ${res.out}`)) return res;
  // The local declaration vanished (e.g. project deleted) but the kit-added marketplace is still known
  // globally. Remove it everywhere only if no user or project settings declare it.
  const declaredElsewhere = [path.join(CONFIG_DIR, 'settings.json'), path.join(root, '.claude', 'settings.json')].some(
    (f) => readJson(f, {})?.extraKnownMarketplaces?.[item.name],
  );
  if (declaredElsewhere) return { ok: true, note: 'kept (declared in user or project settings)' };
  return sh('claude', ['plugin', 'marketplace', 'remove', item.name], { cwd: root });
}

function cleanupClaudeDir(root, p) {
  const dir = path.join(root, '.claude');
  const f = path.join(dir, 'settings.local.json');
  if (!p.hadSettingsLocal && fs.existsSync(f)) {
    const j = readJson(f, null);
    const empty = j && Object.values(j).every((v) => v && typeof v === 'object' && Object.keys(v).length === 0);
    if (empty) fs.rmSync(f);
  }
  if (!p.hadClaudeDir && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function removeItem(root, item, ledger) {
  if (item.kind === 'mcp') return sh('claude', ['mcp', 'remove', item.name, '--scope', 'local'], { cwd: root });
  if (item.kind === 'plugin') return sh('claude', ['plugin', 'uninstall', item.name, '--scope', 'local'], { cwd: root });
  if (item.kind === 'marketplace') return removeMarketplace(root, item, ledger);
  if (item.kind === 'git-exclude') {
    if (!fs.existsSync(item.file)) return { ok: true };
    const lines = fs.readFileSync(item.file, 'utf8').split('\n');
    const i = lines.lastIndexOf(item.line);
    if (i >= 0) lines.splice(i, 1);
    fs.writeFileSync(item.file, lines.join('\n'));
    return { ok: true };
  }
  return { ok: false, err: `unknown item kind ${item.kind}` };
}

// Something already removed by hand counts as removed, so a retry can finish.
function alreadyGone(res) {
  return /not found|not installed|no mcp server|does not exist|no such/i.test(`${res.err || ''} ${res.out || ''}`);
}

function uninstallProject(r, p, ledger, flags) {
  const failed = [];
  // Local-scope config is keyed by project path; a deleted project is recreated briefly so the
  // claude CLI resolves the same key instead of the current directory's.
  let created = null;
  try {
    if (!fs.existsSync(r)) {
      created = r;
      while (!fs.existsSync(path.dirname(created))) created = path.dirname(created);
      fs.mkdirSync(r, { recursive: true });
    }
    for (const item of [...p.items].reverse()) {
      let res;
      try {
        res = removeItem(r, item, ledger);
      } catch (e) {
        res = { ok: false, err: e.message };
      }
      if (!res.ok && alreadyGone(res)) res = { ok: true, note: 'already gone' };
      const note = res.ok ? (res.note ? `: ${res.note}` : '') : `: ${res.err}`;
      console.log(`${res.ok ? 'removed' : 'FAILED '} ${item.kind} ${item.name || item.line} (${r})${note}`);
      if (!res.ok) failed.unshift(item);
    }
    if (!failed.length) cleanupClaudeDir(r, p);
  } finally {
    if (created) fs.rmSync(created, { recursive: true, force: true });
  }
  if (flags.purge && fs.existsSync(path.join(r, '.crash-kit'))) {
    fs.rmSync(path.join(r, '.crash-kit'), { recursive: true, force: true });
    console.log(`removed artifacts ${path.join(r, '.crash-kit')}`);
  }
  // Failed items stay in the ledger so the next uninstall retries them.
  return updateLedger((l) => {
    if (failed.length) l.projects[r].items = failed;
    else delete l.projects[r];
  });
}

function removeLines(file, lines, deleteIfBlank) {
  if (!fs.existsSync(file)) return;
  const drop = new Set(lines);
  const kept = fs.readFileSync(file, 'utf8').split('\n').filter((l) => !drop.has(l));
  if (deleteIfBlank && kept.every((l) => !l.trim())) fs.rmSync(file);
  else fs.writeFileSync(file, kept.join('\n'));
}

function uninstallGlobal() {
  const ledger = loadLedger();
  for (const g of [...ledger.global].reverse()) {
    if (g.kind !== 'cli') continue;
    if (g.dirExisted) for (const e of g.createdEntries || []) fs.rmSync(path.join(g.installDir, e), { recursive: true, force: true });
    else fs.rmSync(g.installDir, { recursive: true, force: true });
    for (const [file, info] of Object.entries(g.rcAdded || {})) removeLines(file, info.lines, info.created);
    console.log(`removed ${g.dep} (${g.dirExisted ? 'kit-created entries in ' : ''}${g.installDir})`);
  }
  updateLedger((l) => (l.global = []));
}

function cmdUninstall(root, flags) {
  let ledger = loadLedger();
  const roots = flags.all ? Object.keys(ledger.projects) : [root];
  let failures = 0;
  for (const r of roots) {
    const p = ledger.projects[r];
    if (!p) {
      console.log(`nothing recorded for ${r}`);
      continue;
    }
    ledger = uninstallProject(r, p, ledger, flags);
    if (ledger.projects[r]) failures++;
  }

  // Global CLI installs go only when no project still uses the kit.
  if (Object.keys(ledger.projects).length === 0) uninstallGlobal();
  else if (ledger.global.length) console.log(`kept global tools (still used by: ${Object.keys(ledger.projects).join(', ')})`);

  if (failures) {
    console.log('\nSome items failed and stay in the ledger. Fix the cause and run uninstall again.');
    process.exitCode = 1;
  }

  if (flags.self) {
    if (Object.keys(loadLedger().projects).length) {
      console.log('NOT removing the kit: projects still have kit-installed tools. Run with --all --self after fixing failures.');
      return;
    }
    const u = sh('claude', ['plugin', 'uninstall', KIT_PLUGIN_ID, '--scope', 'user']);
    console.log(`${u.ok ? 'removed' : 'FAILED '} plugin ${KIT_PLUGIN_ID}${u.ok ? '' : ': ' + u.err}`);
    const m = sh('claude', ['plugin', 'marketplace', 'remove', KIT_MARKETPLACE]);
    console.log(`${m.ok ? 'removed' : 'FAILED '} marketplace ${KIT_MARKETPLACE}${m.ok ? '' : ': ' + m.err}`);
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    console.log(`removed ${STATE_DIR}`);
  }
}

// ---------- baseline / ship-plan ----------
// crash-kit:fix records the working tree before its first edit. ship-plan then tells the fix's
// changes apart from changes the user already had, whole files or hunks inside one file.

const BASELINE_MAX_BYTES = 5 * 1024 * 1024;

function git(root, args) {
  const r = cp.spawnSync('git', args, { cwd: root, maxBuffer: 512 * 1024 * 1024 });
  return { ok: r.status === 0, status: r.status, out: r.stdout || Buffer.alloc(0), err: String(r.stderr || '').trim() };
}

function changedPaths(root) {
  const r = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!r.ok) throw new Error(`git status failed: ${r.err}`);
  const parts = r.out.toString('utf8').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    out.push({ path: parts[i].slice(3), code });
    if (code[0] === 'R' || code[0] === 'C') i++; // the next entry is the rename source
  }
  return out;
}

function readBuf(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function sameBuf(a, b) {
  return a === b || (a !== null && b !== null && a.equals(b));
}

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function headOf(root) {
  const r = git(root, ['rev-parse', 'HEAD']);
  return r.ok ? r.out.toString().trim() : null;
}

function cmdBaseline(root, flags) {
  const dir = path.join(root, '.crash-kit', 'baseline');
  const metaFile = path.join(dir, 'meta.json');
  const head = headOf(root);
  const old = readJson(metaFile, null);
  // Keep the first baseline of a fix session: later clusters must not count earlier fixes as "before".
  if (old && old.head === head && !flags.force) {
    return console.log(`baseline kept: taken ${old.createdAt} at HEAD ${String(head).slice(0, 10)}; ${old.entries.length} paths were dirty before the fixes (--force retakes it)`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  const entries = [];
  for (const c of changedPaths(root)) {
    const buf = readBuf(path.join(root, c.path));
    const e = { path: c.path, code: c.code, exists: buf !== null };
    if (buf && buf.length > BASELINE_MAX_BYTES) e.skipped = true;
    else if (buf) {
      const copy = path.join(dir, 'files', c.path);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, buf);
    }
    entries.push(e);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(metaFile, JSON.stringify({ head, createdAt: new Date().toISOString(), entries }, null, 2));
  console.log(`baseline: HEAD ${String(head).slice(0, 10)}; ${entries.length} paths dirty before the fixes${entries.length ? ': ' + entries.slice(0, 8).map((e) => e.path).join(', ') + (entries.length > 8 ? ', ...' : '') : ''}`);
}

function cmdShipPlan(root) {
  const dir = path.join(root, '.crash-kit', 'baseline');
  const meta = readJson(path.join(dir, 'meta.json'), null);
  const now = changedPaths(root);
  if (!meta) {
    console.log('NO BASELINE: cannot tell the fix changes from changes made before the fix. Changed now:');
    for (const c of now) console.log(`  ${c.code} ${c.path}`);
    console.log('Ask the user which files and hunks belong to the fixes.');
    return;
  }
  const head = headOf(root);
  const planDir = path.join(root, '.crash-kit', 'ship', 'plan');
  fs.rmSync(planDir, { recursive: true, force: true });
  const base = new Map(meta.entries.map((e) => [e.path, e]));
  const nowSet = new Set(now.map((c) => c.path));
  const fix = [];
  const before = [];
  const mixed = [];
  const ask = [];
  for (const p of [...new Set([...nowSet, ...base.keys()])].sort()) {
    const b = base.get(p);
    if (!b) {
      fix.push(p);
      continue;
    }
    if (b.skipped) {
      ask.push(`${p}: larger than ${BASELINE_MAX_BYTES} bytes, not in the baseline`);
      continue;
    }
    const cur = readBuf(path.join(root, p));
    const was = b.exists ? readBuf(path.join(dir, 'files', p)) : null;
    if (sameBuf(was, cur)) {
      before.push(`${p} (${b.code.trim()})`);
      continue;
    }
    if (b.code === '??' || !was || !cur) {
      ask.push(`${p}: ${b.code === '??' ? 'new before the fix and edited by it' : !cur ? 'deleted during the fix' : 'deleted before the fix and recreated'}; stage it whole or leave it out`);
      continue;
    }
    const headBlob = git(root, ['show', `HEAD:${p}`]);
    if (!headBlob.ok) {
      ask.push(`${p}: not in HEAD`);
      continue;
    }
    // HEAD + (baseline -> current) = HEAD with only the fix's edits.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-kit-merge-'));
    const files = ['head', 'baseline', 'current'].map((n) => path.join(tmp, n));
    fs.writeFileSync(files[0], headBlob.out);
    fs.writeFileSync(files[1], was);
    fs.writeFileSync(files[2], cur);
    const merged = git(root, ['merge-file', '-p', ...files]);
    const diff = git(root, ['diff', '--no-index', '--no-color', '--', files[1], files[2]]).out.toString();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (merged.status !== 0) {
      ask.push(`${p}: the fix edits overlap the earlier changes (${merged.status > 0 ? merged.status + ' conflicts' : merged.err})`);
      continue;
    }
    if (sameBuf(merged.out, headBlob.out)) {
      ask.push(`${p}: the fix undid earlier changes; nothing left to stage automatically`);
      continue;
    }
    const staged = path.join(planDir, p);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, merged.out);
    fs.writeFileSync(`${staged}.fix.diff`, diff);
    const lines = diff.split('\n');
    const plus = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
    const minus = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
    const mode = (git(root, ['ls-files', '-s', '--', p]).out.toString().split(' ')[0] || '').trim() || '100644';
    mixed.push({ p, staged: path.relative(root, staged), plus, minus, mode });
  }

  console.log(`baseline: taken ${meta.createdAt} at HEAD ${String(meta.head).slice(0, 10)}; ${meta.entries.length} paths were dirty then`);
  if (meta.head !== head) console.log(`WARNING: HEAD moved to ${String(head).slice(0, 10)} since the baseline; check the plan by hand.`);
  if (now.some((c) => c.code[0] !== ' ' && c.code[0] !== '?')) console.log('WARNING: the index already has staged changes; `git diff --cached` them before staging more.');
  if (fix.length) console.log(`\nFix files (clean before the fix), stage by name:\n  git add -- ${fix.map(shq).join(' ')}`);
  if (mixed.length) {
    console.log('\nFiles with earlier changes and fix changes, stage only the fix part:');
    for (const m of mixed) {
      console.log(`  ${m.p}: fix part +${m.plus} -${m.minus} lines, diff in ${m.staged}.fix.diff`);
      console.log(`  git update-index --cacheinfo ${m.mode} "$(git hash-object -w -- ${shq(m.staged)})" ${shq(m.p)}`);
    }
  }
  if (before.length) console.log(`\nChanged before the fix and untouched by it, leave out:\n  ${before.join('\n  ')}`);
  if (ask.length) console.log(`\nAsk the user (cannot split automatically):\n  ${ask.join('\n  ')}`);
  if (!fix.length && !mixed.length && !ask.length) console.log('\nNo fix changes found.');
  console.log('\nAfter staging: git diff --cached --stat, and git status --short for what stays unstaged.');
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = a._;
  const root = projectRoot(a.flags.project || process.cwd());
  switch (cmd) {
    case 'check':
      return cmdCheck(root, a.flags);
    case 'install':
      return cmdInstall(root, rest);
    case 'workspace':
      return cmdWorkspace(root);
    case 'uninstall':
      return cmdUninstall(root, a.flags);
    case 'ledger':
      return console.log(JSON.stringify(loadLedger(), null, 2));
    case 'baseline':
      return cmdBaseline(root, a.flags);
    case 'ship-plan':
      return cmdShipPlan(root);
    default:
      console.log('usage: kit.cjs check|install|workspace|uninstall|ledger|baseline|ship-plan');
      process.exitCode = 2;
  }
}

module.exports = { parseArgs, versionOf, cmpVersion, loadLedger, saveLedger, updateLedger, record, snapshotProject, removeLines };

if (require.main === module) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exitCode = 1;
  });
}
