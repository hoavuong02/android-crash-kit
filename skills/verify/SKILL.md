---
name: verify
description: After a release that contains crash or ANR fixes, check Crashlytics for the fixed issues on the new version, compare with older versions, check the "not verified" watch items, and recommend close, keep watching, or reopen. Invoke it by itself when the user says the fix version shipped, asks whether the fixes worked, or asks to check or close the issues after release (sau release, đã phát hành, kiểm chứng, đóng issue). No slash command is needed.
argument-hint: "[--version \"x (y)\"] [--days 14]"
---

# crash-kit verify

Input: `$ARGUMENTS`

Mode: read-only on code. Writes only `.crash-kit/verify/` and, after the user says yes, Crashlytics notes or issue state.
Talk to the user in their language.

## 1. Inputs
- Read `.crash-kit/watch.md` (written by `crash-kit:fix`). It lists issue ids per fixed cluster, the version to watch, and the not-verified items. If it is missing, read the newest `.crash-kit/triage/*.md` and the `report.md` files under `.crash-kit/issues/`.
- Preflight: `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --offline`.
- Fixed version: from `--version`, else from `watch.md`. Ask the user once if neither exists. A version that has not shipped has no data: say so and stop.

## 2. Collect
For each watched issue id:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/crashlytics.cjs" fetch <id> --app <APP_ID> --days 14 --events 3
```
`stats.json` has events and users per version. Compare the fixed version with the previous two.
Also run `top --version "<fixed version>" --type <ANR|FATAL> --n 50 --out .crash-kit/verify/top.json` to find **new or regressed** issues on the fixed version, including issues that did not exist before.
For each event on the fixed version, check the `buildStamp` revision: it must contain the fix commit (`git merge-base --is-ancestor <fix> <rev>`). An event from an older build does not count against the fix.

## 3. Judge
- Exposure matters. The fixed version needs real traffic: compare users on it with the old version at the same age. Under about a quarter of the old version's users, or fewer than 3 days, means `TOO_EARLY`.
- Per issue: `FIXED_SO_FAR` (zero events with real exposure), `IMPROVED` (rate per user dropped), `UNCHANGED`, `REGRESSED`, `TOO_EARLY`.
- For each item in the watch list "not verified", check it: for example background cold start events (`processState BACKGROUND`), events whose first app frame is the init method, or new issues from the changed code. Say what you looked at.
- Never claim success from silence alone when the exposure is low.

## 4. Report
Write `.crash-kit/verify/<date>.md`: table of issue id, cluster, before and after (events and users by version), verdict, evidence, next action. Show the table to the user.
Then ask with AskUserQuestion which actions to take:
- Post a note with the verdict (`crashlytics_create_note` or the script `note`).
- Close the issues that are `FIXED_SO_FAR` with enough exposure (`crashlytics_update_issue`, state `CLOSED`). Never close the others.
- Run `crash-kit:fix` again on a `REGRESSED` or `UNCHANGED` issue.
Update `watch.md`: remove closed clusters, keep the rest with the new check date.
