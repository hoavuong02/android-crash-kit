---
name: fix
description: Fix Android crashes or ANRs from Firebase Crashlytics - one issue (link or id), or a whole root-cause cluster or batch from a crash-kit triage report ("fix all issues in the report", "sửa hết lỗi trong báo cáo"). Fetches every thread of recent events, diagnoses against the code at the event's git revision, reproduces on a device, applies a minimal fix in the working tree (no commit), verifies, and writes a report. Invoke it by itself whenever the user asks to fix, sửa, or xử lý crashes or ANRs, pastes a console.firebase.google.com crashlytics link, gives an issue id, or approves fixing triage clusters. No slash command is needed.
argument-hint: "<crashlytics-link | issue-id | --from-triage [date|cluster N,M|all]> [--no-repro] [--app APP_ID]"
---

# crash-kit fix

Input: `$ARGUMENTS`

Mode: fix and verify in the working tree. **Never commit, push, or close the Crashlytics issue.**
Write to Crashlytics (notes) only after the user says yes.
Talk to the user in their language. Keep code, frames and commands verbatim.

## Batch mode (`--from-triage`, or the user asks to fix the issues or clusters in a triage report)

Use this instead of fixing by hand. The triage report is `.crash-kit/triage/<date>.md` (newest when no date is given).
1. Read the report. Take the chosen clusters (`cluster N,M`, `all`, or the ones the user named). Skip `monitor` and `needs more data` clusters unless the user asks.
2. Order clusters by rank. Per cluster, the primary issue id is the one with the most users. The other ids go into its report.
3. Before any edit, show **one plan for the whole batch** and wait for approval: per cluster the files, the change, behaviour or init-order impact, dependency bumps, and how you will verify. A plan the user approved earlier in the conversation counts.
4. Run steps 0-8 below per cluster, one at a time. Verify a cluster before you start the next. Reuse the device, build and notes between clusters.
5. If a fix attempt breaks the app (crash on launch, failed build), revert that attempt, record it in the cluster report and in project-notes, and continue with an alternative or report it as blocked.
6. At the end give one summary table: cluster, issue ids, status (fixed, blocked, monitor), verified how, **not verified**. Then run the end-of-task steps in section 9.

## 0. Preflight

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --offline
```
- If it prints `Ready:   yes` and `Artifacts: ... (git-ignored)`, print one status line and continue.
- Otherwise invoke the `crash-kit:setup` skill, then resume.
- If the user declines a tool, continue in degraded mode and say what is lost:
  - No device: no repro.
  - No android-skills: use `${CLAUDE_PLUGIN_ROOT}/references/anr-playbook.md` only.
  - No Firebase MCP: notes go through the script.

Read `.crash-kit/project-notes.md` if it exists.

Before the first edit, record the working tree, so `crash-kit:ship` can tell your changes from changes the user already had:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" baseline
```
- It copies every dirty or untracked file to `.crash-kit/baseline/`. It does not stash or touch the working tree.
- Run it once per fix session, also in batch mode. A rerun at the same HEAD keeps the first baseline. Never pass `--force` after you have edited files.
- If it lists dirty files, tell the user in one line that these changes are kept out of the fix.

## 1. Fetch

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/crashlytics.cjs" fetch "<link or id>" [--app <APP_ID>]
```
- Quote the link.
- If the app id is ambiguous, ask the user which app (show the listed candidates), then rerun with `--app`.
- Read `.crash-kit/issues/<id>/dossier.md`. Use offset/limit chunks if it is large.
- Grep `events/*.txt` for extra threads or frames. Do not read them whole.
- Read `${CLAUDE_PLUGIN_ROOT}/references/crashlytics-data.md` once if anything in the data is unclear.

## 2. Map to code

- The `rev` in the dossier is the git revision of the build. Run `git cat-file -e <rev>`. If it exists and the file changed since then (`git diff --stat <rev> HEAD -- <file>`), read the old version with `git show <rev>:<path>` for line numbers. The fix goes on the current code.
- Open every `[APP]` frame. For library frames, find the library version in Gradle (`gradle/libs.versions.toml`, `build.gradle*`).
- Note the component that started the work: Application, Activity, Service, Receiver, Worker.
- **Fix history.** For every `[APP]` file, run `git log --oneline -5 -- <file>` and read `.crash-kit/watch.md` and the old `report.md` files. If an earlier commit already tried to fix this crash (same frame or same issue id) and it still occurs on a build that contains that commit, that earlier fix did not work. Say so in `analysis.md`, find out why (the guard never ran, wrong layer, wrong event), and do not stack another guess on top of it.

## 3. Diagnose

- **Crash (FATAL / NON_FATAL)**: follow `${CLAUDE_PLUGIN_ROOT}/references/crash-playbook.md`.
- **ANR**:
  - If the `anr-audit-and-fix` skill (android-skills) is available, invoke it and use its Path B (trace-driven diagnosis) on the dossier and the event dumps.
  - Always apply `${CLAUDE_PLUGIN_ROOT}/references/anr-playbook.md` sections 1-4 for Crashlytics-specific signals.
  - **No stack data** (`nativePollOnce`, "root cause unknown"): follow anr-playbook section 5. Use the `crash-kit:anr-audit` skill for the suspects. Ask the user for the Play Console ANR cluster or subject when it would decide the case.

Write `.crash-kit/issues/<id>/analysis.md`:
- Candidates (at most 5), each with evidence for and against.
- The chosen cause, the verdict class, and the confidence.
- A repro recipe.

## 4. Decide

- Verdict `EXTERNAL_BOTTLENECK`, `PLATFORM_OEM` or `INSUFFICIENT_DATA`: do not change code.
  - Report the cause and the monitoring.
  - Propose instrumentation (custom keys, logs, an `ApplicationExitInfo` reader).
  - Ask before adding instrumentation.
- Ask before changing code if any of these is true:
  - Confidence is not high.
  - The fix changes user-visible behaviour, SDK init order (ads, billing, analytics), or shared modules.
  - The fix needs a dependency upgrade.

  In the question, show the plan in 3-6 lines and offer alternatives.
- Otherwise continue to the fix.

## 5. Reproduce (skip with `--no-repro`)

Invoke the `crash-kit:repro` skill with the issue id. Use the recipe from `analysis.md`.
Reproduction is evidence, not a gate: when it is `NOT_REPRODUCED` within the time-box, continue on evidence and say so.

## 6. Fix

- Moving SDK init off the main thread or out of `Application.onCreate`: first do the dependency scan in `${CLAUDE_PLUGIN_ROOT}/references/anr-playbook.md` section 6a. Do not skip it.
- Make the smallest change at the responsible layer. Match the surrounding code style. No unrelated refactors.
- Add a regression check unless it is impossible; say why when you skip it:
  - A unit test for pure logic.
  - A Maestro flow for UI paths (keep it in `.crash-kit/issues/<id>/repro/` and ask before moving it into the repo).
- Library defect: prefer a version upgrade with a changelog reference, or a guarded workaround. Never patch vendored SDK code without asking.
- Label every fix with a `kind`:
  - `root-cause`: the failing frame or state is removed, and the evidence shows it (repro before and after, or a test).
  - `mitigation`: a guard, retry or workaround around a cause you did not remove.
  - `guess`: a change made on a hypothesis you could not confirm.
- A `mitigation` or `guess` must carry a signal that proves the new path ran in production: a Crashlytics custom key or log line, for example `setCustomKey("guard_fired", true)`. Without a signal `crash-kit:verify` cannot tell "fix works" from "fix never ran". Ask before adding it when it touches shared code.
- A race or OEM-only crash that you cannot repro is `unverifiable-on-device`. Do not call it verified because cold starts passed. Write a stress or unit test for the race when the code allows it, and otherwise say so in the report.

## 7. Verify

- Build the variant used for repro, for example `./gradlew :app:assemble<Variant>` or `:app:install<Variant>`, and run the related tests.
- When the change touches a base class or shared mechanism (`BaseActivity`, `Application`, a launcher or listener), list every screen that uses it (grep the flag) and generate one Maestro flow that visits all of them (repro-playbook section 2b). Do not test a sample by hand and leave the rest unmentioned.
- Rerun the repro scenario 3 or more times. Check logcat for crashes and `dumpsys activity exit-info` for no new ANR or crash exit.
- ANR fixes: show the before/after main-thread cost (timestamps, `am start -W`, StrictMode, or Perfetto through the `android-profiler` skill).
- If verification fails, go back to step 3 with the new evidence. At most 2 loops, then report what is known.

## 8. Report

- Write `.crash-kit/issues/<id>/report.md` with `${CLAUDE_PLUGIN_ROOT}/references/report-templates.md`.
- Answer the user with: verdict, root cause, changed files, verification results, residual risk, what to watch after release.
- Ask: "Post a note to the Crashlytics issue?" On yes, use the MCP `crashlytics_create_note`, or the script. Pass the text through a quoted heredoc so backticks and `$` are not expanded:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/crashlytics.cjs" note <id> --app <APP_ID> --text "$(cat <<'EOF'
  <summary + files + verification>
  EOF
  )"
  ```
- Never close the issue now. Close it only after the fixed version ships.

## 9. End of task (also after batch mode, and after any freehand crash work)
- Append to `.crash-kit/project-notes.md`, never skip: working build and install command, exact Activity and component class names, navigation hints, device quirks and the working trigger recipes (for example the unprotected action that cold-starts a receiver), SDK init-order constraints, failed attempts and why.
- Write or update `.crash-kit/watch.md` in the format of `${CLAUDE_PLUGIN_ROOT}/references/report-templates.md` (section "watch.md"): per cluster the issue ids, fix commit or `working tree`, `kind`, version to watch, the `signal`, and every "not verified" item with how to check it in Crashlytics. `crash-kit:verify` parses this file. After `crash-kit:ship`, replace `working tree` with the commit hash.
- List unexplained observations (log lines, warnings) you did not trace. Do not leave them only in chat.
- Tell the user the next steps: `crash-kit:ship` to commit and open the PR, then `crash-kit:verify` after the release.
