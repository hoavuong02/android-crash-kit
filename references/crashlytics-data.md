# Crashlytics data: how the kit reads it

## Two channels

1. `scripts/crashlytics.cjs` (default for reading). It uses the firebase-tools library and the existing
   `firebase login`, and it does not need the MCP server to be loaded. It saves full events to disk and
   prints a compact `dossier.md`. It exists because the Firebase MCP trims ANR and crash events to the
   blamed thread and 20 frames, and has no "full" option. ANR diagnosis needs every thread.
2. Firebase MCP tools from the `firebase` plugin. Use them for writes and for ad-hoc questions:
   - `crashlytics_create_note`, `crashlytics_list_notes`, `crashlytics_update_issue` (OPEN/CLOSED).
   - `crashlytics_get_report` (topIssues, topVersions, topOperatingSystems, topAndroidDevices, topVariants,
     releaseVersions, appSummary).
   - `crashlytics_get_issue`, `crashlytics_list_events`, `crashlytics_batch_get_events`.

   MCP tool names have a prefix that depends on how the server was installed, for example
   `mcp__plugin_firebase_firebase__crashlytics_get_issue`.

## Script commands

Set `K` to the kit root once per session. Always quote links: they contain `&`.

```bash
K="${CLAUDE_PLUGIN_ROOT}"
node "$K/scripts/crashlytics.cjs" parse "<link>"                  # what the link points to + resolved app id
node "$K/scripts/crashlytics.cjs" fetch "<link|issueId>" [--app <APP_ID>] [--events 5]
node "$K/scripts/crashlytics.cjs" top [--type ANR|FATAL|NON_FATAL|crash] [--days 30 | --time <link time=>] [--n 20] [--version "1.0.7 (35)"] [--signal SIGNAL_REGRESSED,SIGNAL_FRESH] [--json] [--out FILE]
                                         [--by-version [--rank active|all]]   # active version, users per version, old-only issues
node "$K/scripts/crashlytics.cjs" note <issueId> --app <APP_ID> --text "$(cat <<'EOF'
...
EOF
)"   # only after the user says yes
```

`fetch` writes `.crash-kit/issues/<issueId>/`:
- `dossier.md`: the summary to read first. Read it in chunks with offset/limit when a tool refuses large files.
- `meta.json`: app id, package, error type, window.
- `issue.json`, `stats.json`.
- `events/<eventId>.json` and `events/<eventId>.txt`: every thread and every frame. Grep these instead of reading them whole.

## Facts that matter

- Console links come in two forms: `/crashlytics/app/android:<package>/issues/<id>` and `/crashlytics/app/<appId>/issues/<id>`.
- `sessionEventKey=<eventId>` selects a specific event. `fetch` shows it as event 1.
- `subIssues=<variantId>` selects a variant.
- `time=` values like `last-seven-days`, `90d`, or `start:end` in ms.
- The app id is resolved from the link, then from `google-services.json` (non-debug first), then from Firebase. Debug builds can use another Firebase project.
- Data windows are at most 90 days.
- `fetch` shows the link's event first, then the newest events.
- `buildStamp` of an event contains the git `revision` of the build. Use it to read the exact source.
- Frames carry `owner`: `DEVELOPER` (marked `[APP]` in the dossier), `THIRD_PARTY`, or platform. `blamed: true` marks the frame Crashlytics blames.
- ANRs titled "Native method - android.os.MessageQueue.nativePollOnce / Root cause for this ANR is unknown" may have **no threads at all**. See `anr-playbook.md` section 5.
- Crashlytics collects ANRs only on Android 11+, through `ApplicationExitInfo`.
- `processState` is `FOREGROUND` or `BACKGROUND` at the time of the event.
- The `topIssues` report rejects an issue filter. The script reads the issue's row from the unfiltered ranking.

## Failure handling

- `Not logged in`: ask the user to run `! npx -y firebase-tools@latest login`. Then retry.
- `Crashlytics API is disabled for project N`: firebase-tools 15.39+ bills calls to the app's own project, and that project has not enabled the Crashlytics API. The script already tried every firebase-tools copy on the machine. Show the user the printed enable link, and use the MCP tools until it is enabled. `CRASH_KIT_FIREBASE_TOOLS=<dir>[:<dir>]` pins which copies the script uses.
- `PERMISSION_DENIED`: the logged-in account has no access to that project. Ask which account to use: `npx firebase-tools login:use <email>` or `login:add`.
- `Internal API changed`: the firebase-tools internals moved. Fall back to the MCP tools: `crashlytics_get_issue`, then `crashlytics_list_events` with `pageSize` 3, then `crashlytics_batch_get_events`. Note that the threads are trimmed.
