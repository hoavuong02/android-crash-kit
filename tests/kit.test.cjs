'use strict';
// Run: node --test tests/*.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-kit-state-'));
process.env.CRASH_KIT_STATE_DIR = STATE;
const kit = require('../scripts/kit.cjs');
const { hint } = require('../scripts/route-hint.cjs');

test('parseArgs reads value and bool flags, rejects unknown and missing values', () => {
  const a = kit.parseArgs(['check', '--json', '--project=/x y', '--offline']);
  assert.deepStrictEqual(a._, ['check']);
  assert.strictEqual(a.flags.json, true);
  assert.strictEqual(a.flags.project, '/x y');
  assert.throws(() => kit.parseArgs(['--nope']), /unknown flag/);
  assert.throws(() => kit.parseArgs(['--project']), /needs a value/);
  assert.throws(() => kit.parseArgs(['--project', '--json']), /needs a value/);
});

test('versionOf and cmpVersion', () => {
  assert.strictEqual(kit.versionOf('Maestro 2.10.0 (build)'), '2.10.0');
  assert.strictEqual(kit.versionOf('none'), null);
  assert.ok(kit.cmpVersion('2.10.0', '2.9.9') > 0);
  assert.ok(kit.cmpVersion('1.0', '1.0.1') < 0);
  assert.strictEqual(kit.cmpVersion('1.2', '1.2.0'), 0);
});

test('ledger: records survive a reload and unreadable ledger is never overwritten', () => {
  const root = '/tmp/fake-project';
  kit.record(root, { type: 'plugin', id: 'firebase' }, kit.snapshotProject(root));
  kit.record(root, { type: 'mcp', id: 'maestro' });
  const l = kit.loadLedger();
  assert.deepStrictEqual(l.projects[root].items.map((i) => i.id), ['firebase', 'maestro']);
  const file = path.join(STATE, 'ledger.json');
  fs.writeFileSync(file, '{broken');
  assert.throws(() => kit.loadLedger(), /refusing to overwrite/);
  assert.throws(() => kit.record(root, { type: 'x', id: 'y' }), /refusing to overwrite/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{broken');
});

test('route-hint: routes crash work, stays silent otherwise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-kit-proj-'));
  fs.mkdirSync(path.join(dir, '.crash-kit'));
  assert.match(hint('fix hết các lỗi đã liệt kê trong báo cáo ANR', dir), /crash-kit:fix/);
  assert.match(hint('sửa lỗi crash này', '/nonexistent'), /crash-kit:fix/);
  assert.match(hint('https://console.firebase.google.com/project/x/crashlytics/app/android:y/issues/z', '/nonexistent'), /crash-kit:fix/);
  assert.match(hint('release xong rồi, verify crash sau release', dir), /crash-kit:verify/);
  assert.match(hint('commit crash fix và tạo PR', dir), /crash-kit:ship/);
  assert.strictEqual(hint('đổi màu nút Premium', dir), '');
  assert.strictEqual(hint('fix typo trong README', '/nonexistent'), '');
});

test('baseline + ship-plan: stage only the fix part of a file that also has earlier changes', () => {
  const cp = require('child_process');
  const KIT = path.join(__dirname, '..', 'scripts', 'kit.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-kit-ship-'));
  const run = (cmd, args) => cp.execFileSync(cmd, args, { cwd: dir, encoding: 'utf8' });
  const write = (f, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), s);
  };
  const lines = (n, tag) => Array.from({ length: n }, (_, i) => `${tag} line ${i + 1}`).join('\n') + '\n';
  run('git', ['init', '-q']);
  write('.gitignore', '.crash-kit/\n');
  write('AndroidManifest.xml', lines(30, 'manifest'));
  write('build.gradle.kts', lines(5, 'gradle'));
  write('Clean.kt', lines(5, 'clean'));
  run('git', ['add', '-A']);
  run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);

  // Earlier, unrelated work (like the UMP change in the field report).
  write('build.gradle.kts', lines(5, 'gradle') + 'ump dependency\n');
  write('UmpConsent.kt', 'class UmpConsent\n');
  write('AndroidManifest.xml', lines(30, 'manifest').replace('manifest line 2\n', 'manifest line 2\nump meta-data\n'));
  assert.match(run('node', [KIT, 'baseline']), /3 paths dirty/);

  // The fix.
  write('AndroidManifest.xml', fs.readFileSync(path.join(dir, 'AndroidManifest.xml'), 'utf8').replace('manifest line 28\n', 'manifest line 28\nallowBackup=false\nfullBackupContent=false\n'));
  write('Clean.kt', lines(5, 'clean') + 'fixed\n');
  write('NewTest.kt', 'class NewTest\n');
  assert.match(run('node', [KIT, 'baseline']), /baseline kept/, 'a second fix cluster keeps the first baseline');

  const plan = run('node', [KIT, 'ship-plan']);
  assert.match(plan, /git add -- 'Clean\.kt' 'NewTest\.kt'/);
  assert.match(plan, /AndroidManifest\.xml: fix part \+2 -0 lines/);
  assert.match(plan, /leave out:\n {2}UmpConsent\.kt \(\?\?\)\n {2}build\.gradle\.kts \(M\)/);
  for (const l of plan.split('\n').filter((l) => /^\s+git (add|update-index)/.test(l))) run('bash', ['-c', l.trim()]);

  const staged = run('git', ['diff', '--cached', '--', 'AndroidManifest.xml']);
  assert.match(staged, /\+allowBackup=false/);
  assert.doesNotMatch(staged, /ump/);
  assert.deepStrictEqual(run('git', ['diff', '--cached', '--name-only']).trim().split('\n'), ['AndroidManifest.xml', 'Clean.kt', 'NewTest.kt']);
  assert.match(fs.readFileSync(path.join(dir, 'AndroidManifest.xml'), 'utf8'), /ump meta-data/, 'the working tree is untouched');
});
