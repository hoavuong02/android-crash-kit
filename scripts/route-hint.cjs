#!/usr/bin/env node
// UserPromptSubmit hook: when a prompt is about crash/ANR work, tell the model to use the kit skills.
// Silent (no output) when the prompt is unrelated, so normal chats are not affected.
'use strict';
const fs = require('fs');
const path = require('path');

const TOPIC = /crashlytics|\banrs?\b|\bcrash(es|ed|ing)?\b|nativePollOnce|issue\s*id|triage|báo cáo lỗi|lỗi\s+(crash|anr)|sập app|treo app/i;
const FIX = /\bfix\b|sửa|khắc phục|xử lý|giải quyết/i;
const VERIFY = /(sau (khi )?release|đã (phát hành|ship)|verify|kiểm chứng|đóng issue|close issue|regress)/i;
const SHIP = /(commit|push|\bpr\b|pull request)/i;

function hint(prompt, cwd) {
  const hasKit = fs.existsSync(path.join(cwd, '.crash-kit'));
  const link = /console\.firebase\.google\.com\/.*crashlytics/i.test(prompt);
  if (!link && !(hasKit && TOPIC.test(prompt)) && !(TOPIC.test(prompt) && FIX.test(prompt))) return '';
  const lines = ['crash-kit routing (do not freehand crash/ANR work):'];
  if (link || FIX.test(prompt)) {
    lines.push('- User wants crash/ANR fixes, or pasted a Crashlytics link: invoke the Skill `crash-kit:fix`.');
    lines.push('  For "fix all / fix the clusters in the report": `crash-kit:fix` with `--from-triage` (batch mode). A slash command is NOT required.');
  }
  lines.push('- Lists of issues, top crashes, ANR list, release health: `crash-kit:triage`.');
  lines.push('- Reproduce only: `crash-kit:repro`. Static ANR risk scan: `crash-kit:anr-audit`.');
  if (VERIFY.test(prompt)) lines.push('- After release, check fixed issues on the new version: `crash-kit:verify`.');
  if (SHIP.test(prompt) && hasKit) lines.push('- Commit/PR for crash fixes: `crash-kit:ship` drafts the message and PR body from the kit reports.');
  return lines.join('\n');
}

module.exports = { hint };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    try {
      const j = JSON.parse(raw || '{}');
      const text = hint(String(j.prompt || ''), j.cwd || process.cwd());
      if (text) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }));
      }
    } catch (_) {
      // never block the user's prompt
    }
  });
}
