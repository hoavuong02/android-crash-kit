---
name: ship
description: Prepare the commit message and pull request text for crash or ANR fixes made with crash-kit, from the kit's reports (root cause, files, verification table, not-verified items, behaviour changes, Crashlytics issue ids). Invoke it by itself when the user asks to commit, push, or open a PR for the crash fixes. It commits or opens the PR only when the user asked for it in this request.
argument-hint: "[--pr] [--base <branch>]"
---

# crash-kit ship

Input: `$ARGUMENTS`

Talk to the user in their language. The commit message and the PR body are written in English, in a normal style.

## 1. Gather
- Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" ship-plan`. It compares the working tree with the baseline that `crash-kit:fix` recorded and sorts the changed files:
  - **Fix files**: clean before the fix. Stage them by name with the printed `git add`.
  - **Files with earlier changes and fix changes**: stage only the fix part with the printed `git update-index` command. Show the user the `.fix.diff` first. Never hand-write a patch for this.
  - **Changed before the fix**: leave out and name them to the user.
  - **Ask the user**: files it cannot split. Ask, do not guess.
- With `NO BASELINE`, or a `WARNING`, show the user `git status --short` and ask which files and hunks belong to the fixes.
- Read `.crash-kit/watch.md`, the newest `.crash-kit/triage/*.md`, and `.crash-kit/issues/<id>/report.md` of the fixed issues.

## 2. Commit message
- Follow the repo's convention: `git log --oneline -10`. Default to Conventional Commits `fix(anr): ...` or `fix(crash): ...`.
- If the `caveman:caveman-commit` skill exists, invoke it to write the message. Otherwise write it yourself.
- Subject says what changed and why in one line. The body lists the Crashlytics issue ids (short id plus cluster name) and notes behaviour changes.
- Commit only when the user asked to commit in this request. Stage as in step 1.
- Before the commit, print `git diff --cached --stat` and `git status --short` (what stays unstaged). Commit only when the staged set is exactly the fix.

## 3. Pull request (only with `--pr` or when the user asked for a PR)
Write `.crash-kit/ship/<date>-pr.md`:
```markdown
## Summary
<one line per cluster: cause and fix>

## Crashlytics issues
<ids, users affected, type>

## Behaviour and init-order changes
<what users or analytics will see differently>

## Verification
| Check | Result |
|---|---|
<device, variant, repro n/N, regression matrix n/N, build, tests>

## Not verified
<each item and how it will be checked after release (see crash-kit:verify)>
```
- Base branch: `--base`, else the release branch the user names, else the repo default.
- Push and `gh pr create` only when the user asked. Never force push.
- Tell the user to run `crash-kit:verify` after the version ships.
