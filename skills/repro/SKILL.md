---
name: repro
description: Reproduce an Android crash or ANR on a connected device or emulator with adb, the android-dev MCP and Maestro flows, capturing logcat, exit reasons, ANR traces and a reusable flow. Use when asked to reproduce or verify a crash/ANR, or as a step of crash-kit:fix.
argument-hint: "<issue-id | description> [--variant <name>]"
---

# crash-kit repro

Input: `$ARGUMENTS`

Follow `${CLAUDE_PLUGIN_ROOT}/references/repro-playbook.md`. It has the safety rules, triggers, detection and the time-box.

## Steps

1. Preflight:
   - Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --offline --json`.
   - Repro needs `adb` with a device, and the android-dev MCP. Maestro is optional.
   - If a tool is missing, invoke `crash-kit:setup`. With no device, stop and report `SKIPPED (no device)`.
2. Context:
   - With an issue id: read `.crash-kit/issues/<id>/dossier.md`, `meta.json`, and `analysis.md` (repro recipe).
   - With a description only: build a short recipe from it. Use `.crash-kit/repro/<short-slug>/` instead of `.crash-kit/issues/<id>/repro/` for all files below.
   - Read `.crash-kit/project-notes.md` for build commands and navigation hints.
3. Device: prefer one matching the dossier's OS and OEM class. Tell the user which device you use. The device is theirs, so obey the safety rules.
4. Build and install the variant: `./gradlew :app:install<Variant>`. If the build fails, report the error and ask. Do not change build files to make it pass.
5. Before any change, write `.crash-kit/issues/<id>/repro/restore.sh` with the undo command of every global setting you plan to change.
6. Baseline: `adb logcat -c`, the exit-info snapshot, and the device time.
7. Trigger: run at most 3 strategies from the recipe and the playbook table. Prefer a Maestro flow (`repro/flow.yaml`) when UI steps are needed, so the same flow can verify the fix.
8. Detect: crash buffer, exit-info diff, ANR traces, screenshots or video when useful.
9. Restore: run `restore.sh`. Confirm the settings are back.
10. Write `repro/result.md` with the status `REPRODUCED n/N`, `NOT_REPRODUCED` or `SKIPPED`, plus device, variant, commit, steps, and evidence file paths.
11. Append durable hints to `.crash-kit/project-notes.md`: install command, screen navigation, device quirks.
