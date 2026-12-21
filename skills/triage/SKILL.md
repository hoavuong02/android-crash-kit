---
name: triage
description: Prioritize many Crashlytics crashes or ANRs - from a Crashlytics issue-list link, a pasted or exported list (CSV, text, screenshot) of ANR/crash clusters from Crashlytics or Play Console, or "top N for the last X days" - group them by root cause, rank by impact, and produce a fix plan. Use for ANR lists, top crashes, release health checks and regression checks after a release. Invoke it by itself when the user pastes an issue list or asks about top ANRs or crashes (also "báo cáo lỗi", "danh sách ANR", "crash nhiều nhất"). No slash command is needed.
argument-hint: "[link | file | anr | crash | regressed] [--days 30] [--version \"x (y)\"] [--top 10]"
---

# crash-kit triage

Input: `$ARGUMENTS`

Goal: a ranked list of **root-cause clusters**, not of issues. One fix often closes several Crashlytics issues.
Crashlytics splits one cause into many issues: for example, the same SDK init on main appears under 3 issue ids.

## 0. Preflight

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --offline`. If it prints `Ready:   NO`, invoke `crash-kit:setup`.
Read `.crash-kit/project-notes.md` if it exists.

## 1. Build the issue list

Pick the source:
- **Type, period or nothing given**:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/crashlytics.cjs" top --type ANR --days 30 --n 30 --by-version --out .crash-kit/triage/top.json
  ```
  - Use `--type FATAL` for crashes.
  - `--by-version` picks the **active version**: the highest version with at least 5% of the crash users in the window. The newest build often has almost no users yet, so it is not the measure.
  - The printed table ranks issues by users on the active version (`active/all` users). Issues seen only on older versions are listed apart.
  - stdout shows the top 15 rows and 5 old-only rows. The full list is in the JSON file. Read it with grep or `node -e`, not whole.
  - If the latest version has few users, say so to the user, name the active version, and offer a wider window.
- **`regressed`** (release regression check): drop `--by-version`, add `--signal SIGNAL_REGRESSED,SIGNAL_FRESH --version "<version from the arguments, or the latest>"` and no `--type` filter. Get the latest version name from `stats.json` of any fetched issue, or from a `top` run without a version filter.
- **Crashlytics list link** (no `/issues/<id>` in it): run `parse`, then `top` with the link's filters: `--type <types>`, `--time <time value from the link>`, `--version "<version>"`.
- **Pasted or exported list (CSV, text, screenshot)**:
  - Extract the rows: title or cluster name, type, users or events, ANR subject when present.
  - Rows with issue ids: use them directly.
  - Play Console clusters have no Crashlytics id. Match them to `top --type ANR --n 100` rows by blamed frame or title.
  - Keep unmatched rows. Play Console subjects (`Broadcast of Intent`, `executing service`, `Input dispatching`) are strong evidence for the "no stack data" ANRs.

Save the normalized list to `.crash-kit/triage/<date>-input.md`.

If `top` or `fetch` fails with "Crashlytics API is disabled", show the user the printed enable link. Until the API is on, use the Firebase MCP tools (`crashlytics_get_report` with `topIssues` / `topVersions`, `crashlytics_list_events`) for the list and tell each analyst to do the same.

## 2. Analyze the top issues

Take the top K issues by users on the active version (default 10, or `--top`). Old-only issues are not analyzed here; they go to section 4. For each one, spawn the kit's `crash-analyst` agent (listed as `crash-kit:crash-analyst`), at most 5 in parallel. Give each agent:
- The issue id.
- The app id.
- The project root.
- The kit root `${CLAUDE_PLUGIN_ROOT}`.

Each agent runs `fetch`, reads the dossier and the app frames, and returns a compact summary. Dossiers stay on disk, which keeps the main context small.

## 3. Cluster

Group issues by root cause, using:
- The same first `[APP]` frame or method, for example `MyApp.initIap` under several issue ids.
- The same SDK call on main.
- The same component and mechanism, for example a cold start in background.
- The same "no stack data" profile: process state, OS, breadcrumb pattern.
- **Prior fixes.** For each cluster, look for earlier attempts: `git log --oneline -5 -- <first app frame file>`, `.crash-kit/watch.md`, `.crash-kit/issues/*/report.md`. Add a "Prior fix" note to the cluster (commit, version, kind). A cluster whose earlier fix shipped and still crashes is `INEFFECTIVE`; rank it by users like any other and name the failed fix in the report.

When unsure, keep issues apart and note the possible link.

## 4. Rank

Score each cluster on:
- Users on the active version, then users in the whole window.
- Trend (regressed or fresh).
- Fix cost and confidence.

Issues seen only on versions older than the active one go to "Fixed in code / only on older versions", not to the ranked table. For each, check whether the code already changed: `git log --oneline <last tag that has the issue>..HEAD -- <file of the first [APP] frame>` (find tags with `git tag --sort=-creatordate`). Name the commit as evidence, or mark it "unknown, watch".

Verdict `EXTERNAL_BOTTLENECK` or `PLATFORM_OEM` clusters go to a "monitor" list.
`INSUFFICIENT_DATA` clusters go to "needs more data", each with an instrumentation proposal.

## 5. Report and choose

- Write `.crash-kit/triage/<date>.md` with the triage template in `${CLAUDE_PLUGIN_ROOT}/references/report-templates.md`.
- Show the user the ranked table, 5-8 rows.
- Ask with AskUserQuestion (multiSelect) which clusters to fix now.
- For each chosen cluster, invoke `crash-kit:fix` in batch mode (`--from-triage <date> cluster N,M`) with the Skill tool. Do not fix by hand.
- If the user does not choose now, end with: "Reply 'fix all' or name the clusters and I will run the fix flow." A later plain-language reply such as "fix hết các lỗi trong báo cáo" must also start `crash-kit:fix --from-triage`.
- Write each fix candidate's expected verification and risk into the report, so the batch plan can reuse them.
