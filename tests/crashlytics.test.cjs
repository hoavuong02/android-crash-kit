'use strict';
// Run: node --test tests/*.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { parseLink, timeWindow, eventDetail, buildDossier, signature, errorTypes, parseArgs } = require('../scripts/crashlytics.cjs');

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
