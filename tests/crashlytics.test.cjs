'use strict';
// Run: node --test tests/*.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { parseLink, timeWindow, eventDetail, buildDossier, signature, errorTypes, parseArgs, pickActiveVersion, cmpVersion, expandIssueId } = require('../scripts/crashlytics.cjs');

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

test('parses a package-style issue link with event, versions and type', () => {
  const l = parseLink(
    'https://console.firebase.google.com/u/0/project/demo-proj/crashlytics/app/android:com.demo.app/issues/80E53A845D7007A8B5DE4FD3E280D782?time=last-seven-days&types=crash&sessionEventKey=6B0D_229&versions=1.0.7%20(35),1.0.6%20(33)',
  );
  assert.strictEqual(l.projectId, 'demo-proj');
  assert.strictEqual(l.package, 'com.demo.app');
  assert.strictEqual(l.issueId, '80e53a845d7007a8b5de4fd3e280d782');
  assert.strictEqual(l.eventId, '6B0D_229');
  assert.deepStrictEqual(l.versions, ['1.0.7 (35)', '1.0.6 (33)']);
  assert.deepStrictEqual(l.types, ['FATAL']);
});

test('parses an appId-style link with a variant', () => {
  const l = parseLink(
    'https://console.firebase.google.com/v1/appid/project/demo-proj/crashlytics/app/1:123:android:abc123/issues/4d05f9e74e77520b418eac3a355108f1?&time=90d&subIssues=5388',
  );
  assert.strictEqual(l.appId, '1:123:android:abc123');
  assert.strictEqual(l.variantId, '5388');
  assert.strictEqual(l.time, '90d');
});

test('parses an issue list link without issue id', () => {
  const l = parseLink('https://console.firebase.google.com/u/1/project/demo-proj/crashlytics/app/android:com.demo.app/issues?types=ANR');
  assert.strictEqual(l.issueId, null);
  assert.deepStrictEqual(l.types, ['ANR']);
});

test('accepts a bare issue id and rejects junk', () => {
  assert.strictEqual(parseLink('4D05F9E74E77520B418EAC3A355108F1').issueId, '4d05f9e74e77520b418eac3a355108f1');
  assert.throws(() => parseLink('hello'));
  assert.throws(() => parseLink('https://example.com/foo'));
});

test('time windows stay inside 90 days', () => {
  const day = 24 * 3600 * 1000;
  const span = (w) => Math.round((Date.parse(w.end) - Date.parse(w.start)) / day);
  assert.strictEqual(span(timeWindow('last-seven-days', 30)), 7);
  assert.strictEqual(span(timeWindow('90d', 30)), 89);
  assert.strictEqual(span(timeWindow(null, 30)), 30);
  assert.strictEqual(span(timeWindow(null, 90)), 89);
  const old = timeWindow('1700000000000:1700086400000', 30);
  assert.ok(Date.now() - Date.parse(old.start) <= 89 * day + 1000, 'custom ranges are clamped too');
  const recent = Date.now() - 3 * day;
  assert.strictEqual(timeWindow(`${recent}:${recent + day}`, 30).start, new Date(recent).toISOString());
});

test('flag parsing and type words', () => {
  assert.deepStrictEqual(errorTypes('crash,ANR,non-fatal'), ['FATAL', 'ANR', 'NON_FATAL']);
  assert.throws(() => errorTypes('boom'));
  assert.strictEqual(parseArgs(['top', '--days=14']).flags.days, '14');
  assert.throws(() => parseArgs(['top', '--dayz', '3']));
  assert.throws(() => parseArgs(['fetch', '--app']));
});

test('app segment without platform prefix is a package', () => {
  const l = parseLink('https://console.firebase.google.com/project/p/crashlytics/app/com.foo/issues');
  assert.strictEqual(l.package, 'com.foo');
  assert.strictEqual(l.platform, undefined);
});

test('ANR dossier keeps blamed thread, BLOCKED helpers, and drops idle/noise threads', () => {
  const e = fixture('anr_event.json');
  const text = eventDetail(e);
  assert.match(text, /"main" tid=1 RUNNABLE BLAMED/);
  assert.match(text, /\[APP\] com\.demo\.app\.MyApp\.initIap \(MyApp\.kt:144\)   <-- blamed/);
  assert.match(text, /"AsyncTask #1" tid=14 BLOCKED/);
  assert.doesNotMatch(text, /Signal Catcher/);
  assert.doesNotMatch(text, /"pool-idle"/);
  assert.match(text, /Thread states \(5 threads\)/);
});

test('ANR without threads is flagged as no stack data', () => {
  const e = fixture('anr_event.json');
  const empty = { ...e, threads: [], blameFrame: undefined };
  assert.match(eventDetail(empty), /NO STACK DATA/);
  assert.strictEqual(signature(empty), '');
});

test('crash dossier shows the exception chain and distribution', () => {
  const e = fixture('crash_event.json');
  const md = buildDossier({
    issue: { id: 'abc', title: 'T', subtitle: 'S', errorType: 'FATAL', variants: [] },
    events: [e, e],
    stats: { versions: [{ name: '1.0.7 (35)', users: 3, events: 4 }], os: [], devices: [] },
    notes: [],
    link: { eventId: null },
    app: { appId: '1:1:android:x', package: 'com.demo.app' },
    window: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
    impact: { events: 4, users: 3 },
  });
  assert.match(md, /Caused by: android\.content\.res\.Resources\$NotFoundException/);
  assert.match(md, /Process state \(sampled 2\): FOREGROUND x2/);
  assert.match(md, /Same top frames as event 1: yes/);
  assert.match(md, /Impact .*: 4 events, 3 users/);
});

test('active version: highest version with a real share of crash users, not the newest build', () => {
  assert.ok(cmpVersion('1.1.0 (792)', '1.0.25 (243)') > 0);
  assert.ok(cmpVersion('15.39.0', '15.32.1') > 0);
  const v = (name, users) => ({ name, users, events: users });
  assert.strictEqual(pickActiveVersion([v('1.0.4 (57)', 300), v('1.1.0 (792)', 100), v('1.1.2 (800)', 2)]).name, '1.1.0 (792)');
  assert.strictEqual(pickActiveVersion([v('1.0.4 (57)', 0)]).name, '1.0.4 (57)');
  assert.strictEqual(pickActiveVersion([]), null);
});

// A fake firebase-tools install. `denied` copies answer every Crashlytics call with the 403 that
// firebase-tools 15.39+ gets for projects without the Crashlytics API; the other copy is like 15.32.1
// (no events.toText, no events.normalizeEventResourceName).
function fakeFirebaseTools(version, denied) {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), `fake-ft-${version}-`));
  const w = (f, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), s);
  };
  const deny = denied ? `throw new Error('HTTP Error: 403, Firebase Crashlytics API has not been used in project 123 before or it is disabled.');` : '';
  const event = JSON.stringify(fixture('crash_event.json'));
  w('package.json', JSON.stringify({ version }));
  w('lib/auth.js', `exports.getGlobalDefaultAccount = () => ({ user: { email: 't@t' }, tokens: {} });`);
  w('lib/requireAuth.js', `exports.requireAuth = async () => {};`);
  w('lib/crashlytics/events.js', `exports.listEvents = async () => { ${deny} return { events: [${event}] }; };
exports.batchGetEvents = async (app, names) => { ${deny} return { events: [] }; };`);
  w('lib/crashlytics/issues.js', `exports.getIssue = async (app, id) => { ${deny} return { id, title: 'T', subtitle: 'S', errorType: 'FATAL', variants: [] }; };`);
  w('lib/crashlytics/notes.js', `exports.listNotes = async () => []; exports.createNote = async () => ({ name: 'n' });`);
  w('lib/crashlytics/reports.js', `
const g = (dim, name, users) => ({ [dim]: dim === 'issue' ? { id: name, title: name, errorType: 'FATAL' } : { displayName: name }, metrics: [{ impactedUsersCount: String(users), eventsCount: String(users) }] });
const perIssue = { old: [['1.0.4 (5)', 300], ['1.1.2 (12)', 0]], a: [['1.1.0 (10)', 30], ['1.0.4 (5)', 20]], b: [['1.1.0 (10)', 40]] };
exports.simplifyReport = (r) => r;
exports.getReport = async (name, app, f) => {
  ${deny}
  if (name === 'topVersions' && f.issueId) return { groups: (perIssue[f.issueId] || []).map(([v, u]) => g('version', v, u)) };
  if (name === 'topVersions') return { groups: [g('version', '1.0.4 (5)', 300), g('version', '1.1.0 (10)', 100), g('version', '1.1.2 (12)', 2)] };
  if (f.versionDisplayNames) return { groups: [g('issue', 'b', 40), g('issue', 'a', 30)] };
  return { groups: [g('issue', 'old', 300), g('issue', 'a', 50)] };
};`);
  return dir;
}

function runKit(args, ftDirs) {
  const proj = fs.mkdtempSync(path.join(require('os').tmpdir(), 'crash-kit-proj-'));
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'crashlytics.cjs'), ...args, '--app', '1:123:android:abc', '--project', proj], {
    encoding: 'utf8',
    env: { ...process.env, CRASH_KIT_FIREBASE_TOOLS: ftDirs.join(path.delimiter) },
  });
  return { proj, out: r.stdout, err: r.stderr, status: r.status };
}

test('fetch skips a firebase-tools copy that gets 403 and still writes the dossier without events.toText', () => {
  const r = runKit(['fetch', '4d05f9e74e77520b418eac3a355108f1', '--events', '3'], [fakeFirebaseTools('15.39.0', true), fakeFirebaseTools('15.32.1', false)]);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.err, /15\.39\.0: Crashlytics API disabled/);
  const dir = path.join(r.proj, '.crash-kit', 'issues', '4d05f9e74e77520b418eac3a355108f1');
  for (const f of ['dossier.md', 'meta.json', 'issue.json', 'stats.json', 'events/BBB_1.txt']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.match(fs.readFileSync(path.join(dir, 'events', 'BBB_1.txt'), 'utf8'), /Caused by: android\.content\.res\.Resources\$NotFoundException/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).firebaseTools, '15.32.1');
});

test('every copy denied: the error names the enable-API link and the MCP fallback', () => {
  const r = runKit(['top'], [fakeFirebaseTools('15.39.0', true)]);
  assert.strictEqual(r.status, 1);
  assert.match(r.err, /apis\/api\/firebasecrashlytics\.googleapis\.com\/overview\?project=123/);
  assert.match(r.err, /crashlytics_get_report/);
});

test('top --by-version ranks by the active version and separates issues only on older versions', () => {
  const r = runKit(['top', '--by-version', '--json'], [fakeFirebaseTools('15.32.1', false)]);
  assert.strictEqual(r.status, 0, r.err);
  const out = JSON.parse(r.out);
  assert.strictEqual(out.activeVersion, '1.1.0 (10)');
  assert.strictEqual(out.latestVersion, '1.1.2 (12)');
  assert.deepStrictEqual(out.rows.map((x) => [x.issueId, x.activeUsers, x.onlyOlderVersions]), [['b', 40, false], ['a', 30, false], ['old', 0, true]]);
  assert.strictEqual(out.rows[0].users, 40, 'an issue outside the all-versions page gets its users from the per-version rows');
  assert.deepStrictEqual(out.rows[2].versions, [{ version: '1.0.4 (5)', users: 300, events: 300 }], 'zero rows are dropped');
});

test('top --out prints the short table, not the JSON', () => {
  const r = runKit(['top', '--by-version', '--json', '--out', '.crash-kit/triage/top.json'], [fakeFirebaseTools('15.32.1', false)]);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.out, /^active version 1\.1\.0 \(10\): 100u of 402u crash users; latest 1\.1\.2 \(12\) has 2u$/m);
  assert.match(r.out, /only on versions older than 1\.1\.0 \(10\) \(1;/);
  assert.match(r.out, /saved: \.crash-kit\/triage\/top\.json/);
  assert.doesNotMatch(r.out, /"rows"/);
  assert.ok(fs.existsSync(path.join(r.proj, '.crash-kit', 'triage', 'top.json')));
});

test('expands a short issue id from .crash-kit artifacts', () => {
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  const full = '3d4a493e7685f03caf942c2214555796';
  fs.mkdirSync(path.join(root, '.crash-kit', 'triage'), { recursive: true });
  fs.writeFileSync(path.join(root, '.crash-kit', 'triage', 'top.json'), JSON.stringify({ rows: [{ issueId: full }] }));
  assert.strictEqual(expandIssueId('3d4a493e', root), full);
  assert.strictEqual(expandIssueId(full.toUpperCase(), root), full.toUpperCase());
  assert.throws(() => expandIssueId('deadbeef', root), /not found/);
  fs.mkdirSync(path.join(root, '.crash-kit', 'issues', '3d4a493e00000000000000000000000f'), { recursive: true });
  assert.throws(() => expandIssueId('3d4a493e', root), /Ambiguous/);
});
