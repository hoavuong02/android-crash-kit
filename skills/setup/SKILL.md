---
name: setup
description: Check and install the tools crash-kit needs in the current project (Firebase plugin with Crashlytics MCP, Google android-skills, android-dev MCP, Maestro) with the user's consent. Use on first use of crash-kit in a project, when another crash-kit skill reports missing tools, or when the user asks to set up, check, or repair the kit.
---

# crash-kit setup

The kit does not ship its tools. They are listed in `${CLAUDE_PLUGIN_ROOT}/deps.json`.
This skill checks them, asks the user, and installs the missing ones at **local scope of this project**.
Every install is recorded in `~/.claude/crash-kit/ledger.json`. `/crash-kit:uninstall` removes only those records.
Tools that already exist (any scope, any name) are reused, marked `external`, and never removed.

## Steps

1. Run the check (online, so the latest versions show):
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --json
   ```
2. Show a short table: tool, what it is for, status, version / latest.
   - Status `ok [kit]`: installed by the kit.
   - Status `ok [external]`: existing install. Reused, never removed.
   - Status `missing`: not installed.
   - Status `disabled`: installed but disabled. Tell the user. Do not enable it yourself.
   - An outdated `external` tool gets a note only. Updating it is the user's decision.
3. If something is missing, ask with AskUserQuestion (multiSelect) which ones to install. Recommend all missing `required` ones. Before the question, say:
   - The install goes to local scope of this project: this machine only, not committed.
   - It uses the latest stable version.
   - `/crash-kit:uninstall` removes it.
   - The Maestro CLI installer runs `curl -fsSL https://get.maestro.mobile.dev | bash`. That downloads and runs a remote script and adds a PATH line to the shell rc file. The uninstall removes that line again.
4. Install the chosen ids:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" install <id> [<id>...]
   ```
   Report each output line. On `ERROR`, show it and stop. Do not retry with other flags.
5. Workspace: if `workspace.ignored` is false, ask how to keep `.crash-kit/` out of git:
   - Add `.crash-kit/` to `.git/info/exclude`: local, not committed. Recommended.
   - The user edits `.gitignore` themselves.
   - Skip.

   For the first option, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" workspace`.
6. Tools the kit does not install:
   - `adb` missing: point to Android SDK platform-tools.
   - `firebase-login` missing: ask the user to run `! npx -y firebase-tools@latest login`.
   - `java` missing: Gradle builds and Maestro need it.
7. If the output contains `RESTART_REQUIRED`, tell the user to restart Claude Code in this project so the new plugins and MCP servers load. For example: `/exit`, then `claude --continue`.
   Crashlytics reading through `scripts/crashlytics.cjs` works before the restart. MCP-based notes and device tools need the restart.
8. End with next steps, in the user's language: restart if `RESTART_REQUIRED`; then triage (`/crash-kit:triage anr`) or paste a Crashlytics link. Say that fixing can be requested in plain language ("fix all the issues in the report") and that no slash command is needed.
9. If `.crash-kit/project-notes.md` does not exist, create it from the template below. Fill it with facts from the check: package, Firebase apps (release vs debug project), connected devices.

## project-notes.md template

```markdown
# crash-kit project notes
Facts learned about this project. crash-kit skills read this first and append new facts at the end of a task.

## App
- Package:
- Firebase apps: release `<appId>` (<projectId>); debug `<appId>` (<projectId>)

## Build and install
- Variants:
- Working install command:

## Navigation hints (for Maestro and repro)

## Devices

## SDK hotspots and decisions
```
