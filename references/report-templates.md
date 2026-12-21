# Report templates

Write reports to `.crash-kit/issues/<issueId>/report.md`. Write them in the user's language and keep code
identifiers verbatim. Keep each section short. Evidence lines cite `file:line`, a frame, or a dossier fact.

## Crash report (FATAL / NON_FATAL)

```markdown
# <issue title>
> **Verdict**: `<APP_DEFECT | LIBRARY_DEFECT | PLATFORM_OEM | BUILD_CONFIG | INSUFFICIENT_DATA>` - <one-line conclusion>

## 1. Facts
- Issue `<id>` (<type>) - <subtitle>; <users> users / <events> events (<window>)
- Versions: <...>; OS: <...>; devices: <...>; process state: <...>; revision: <rev>
- Key frames: <first app frame and the failing call>

## 2. Root cause
<what happens, step by step>
- Fault: <app | library name@version | platform/OEM>
- Evidence: <frames, keys, breadcrumbs, code refs>
- Complexity: <simple | moderately simple | moderately hard | hard>

## 3. Other candidates (rejected)
1. <candidate> - <why rejected>

## 4. Reproduction
- Status: <REPRODUCED n/N | NOT_REPRODUCED | SKIPPED> - <device, OS, variant>
- Steps / flow: <...>  Evidence: <files>

## 5. Fix
- Kind: <root-cause | mitigation | guess>; signal: <custom key or log proving the path ran | none>
- <file:line> - <change and reason>
- Risk: <behaviour change, side effects>

## 6. Verification
- Build: <command, result>
- Tests: <added/ran, result>
- Repro after fix: <n/N runs clean, exit-info clean>

## 7. Follow-up
- Watch version <x> in Crashlytics; close the issue after the fixed version has traffic.
- Crashlytics note: <posted / not posted>
```

## ANR report

If the `android-skills` plugin is installed, use its template:
`anr-audit-and-fix/references/anr_trace_report_template.md`. Its sections are:
- Overview with the verdict.
- 1. Trace validity and context: process, trigger, unresponsive thread, user-perceived, capture delay.
- 2. System health.
- 3. Root cause analysis: thread state, blocking chain, secondary threads, diagnosis label.
- 4. Remediation.

Then append sections 4-7 of the crash report: Reproduction, Fix, Verification, Follow-up.

Without the plugin, use this compact equivalent:

```markdown
> **Overview**: **`<APP_DEFECT | APP_RESOURCE_OVERLOAD | EXTERNAL_BOTTLENECK>`** (`<diagnosis>`) - <one line + evidence>

### 1. Trace validity and context
- Process state: <FOREGROUND/BACKGROUND>; ANR type/subject: <input | broadcast | service | provider | unknown>
- Unresponsive thread: <main | binder | goAsync worker>; user-perceived: <yes/no>
- Capture: <immediate | delayed snapshot / no stack data>

### 2. System health
- <GC, CPU, low-RAM devices, OEM concentration> - contributing factor: <none | external | app>

### 3. Root cause
- Thread state + top blocking frame: <...>
- Blocking chain: <lock holder / sync I/O / binder target / cold start / sync barrier leak>
- Diagnosis: **<label>** (<confirmed | probable | possible>)

### 4. Remediation
1. Code fix: <... or "N/A - external bottleneck">
2. Prevention: <...>
```

## Triage report

```markdown
# Crash/ANR triage - <app> - <date> (<window>, <filters>)

Active version: <version> (<crash users>u of <total>u); latest: <version> (<users>u)

| # | Cluster (root cause) | Issues | Users active/all | Verdict | Prior fix | Fix | Effort | Confidence |
|---|---|---|---|---|---|---|---|---|

## Clusters
### 1. <cluster name>
- Issues: `<id>` (<users>u), ...
- Mechanism: <...>; evidence: <...>
- Fix plan: <...>

## Needs more data
- `<id>`: <why>; instrumentation proposal: <...>

## Fixed in code / only on older versions
| Issue | Users (all) | Last version seen | Evidence (commit or "unknown, watch") |
|---|---|---|---|
```

## watch.md

`crash-kit:fix` writes `.crash-kit/watch.md`; `crash-kit:verify` parses it. One block per fixed cluster:

```markdown
# crash-kit watch (<date>)

## <cluster name>
- issues: `<id>`, `<id>`
- fix: <commit hash | working tree>
- kind: <root-cause | mitigation | guess>
- watch version: <x (build)>
- signal: <custom key or log line that proves the fix path ran | none>
- not verified: <item> -> check: <how to check it in Crashlytics>

## Closed
- <date>: `<id>` <verdict>
```
