# Reproduction playbook

Goal: make the crash or ANR happen on a real device or emulator. Capture evidence. Keep a script that
can run again after the fix (`.crash-kit/issues/<id>/repro/`).

## Safety rules (the device is the user's phone)

- Never factory reset. Never `pm clear` other apps. Never uninstall the app without asking: uninstall deletes its data.
- `adb install -r` keeps the app data.
- Every global setting you change goes into `repro/restore.sh` **before** you change it. Run the restore at the end, also when you fail.
- Ask before you run anything that sends data to real users or backends: purchases, real ads clicks, push to production.

## 0. Prepare

1. Pick a device: android-dev MCP `device_list` or `adb devices -l`. Prefer the OS and OEM class from the dossier distribution. Use an emulator when the OS version matters.
2. Select the variant: `./gradlew :app:tasks --group install -q`. Use a debug or test-ads variant unless the issue is release-only (R8, shrinking). Note: debug builds can report to a different Firebase project (check `meta.json` versus `app/src/debug/google-services.json`).
3. Build and install: `./gradlew :app:install<Variant>`. Record the command that worked in `.crash-kit/project-notes.md`.
4. Baseline:
   - `adb logcat -c`
   - `adb shell dumpsys activity exit-info <pkg> > repro/exit-info-before.txt`
   - Note the device time: `adb shell date`.

## 1. Choose a trigger from the analysis

| Suspected cause | Trigger |
| --- | --- |
| Process death / lost state | App in background, `adb shell am kill <pkg>`, reopen from recents. Or `adb shell settings put global always_finish_activities 1` (restore 0) |
| Config change | `adb shell cmd uimode night yes/no`; `adb shell settings put system font_scale 1.3`; rotate: `settings put system accelerometer_rotation 0` + `user_rotation 1`; per-app locale (A13+): `adb shell cmd locale set-app-locales <pkg> --locales vi-VN` |
| Background cold start (ANR in `BACKGROUND`) | `adb shell am force-stop <pkg>`, then fire the background entry point. Screen events: `adb shell input keyevent KEYCODE_SLEEP`, then `KEYCODE_WAKEUP`, then `adb shell wm dismiss-keyguard`. Boot: reboot the device (ask first). Exported component: `adb shell am broadcast -n <pkg>/<receiver> -a <action>`, `adb shell am start-foreground-service -n <pkg>/<service>`. Push: ask the user to send an FCM test message to the token from logcat |
| Slow device (ANR) | CPU load: `adb shell 'for i in 1 2 3 4 5 6 7 8; do timeout 60 sh -c "while :; do :; done" & done'`. Cold start under load. Low-RAM emulator image |
| Memory pressure | `adb shell am send-trim-memory <pkg> RUNNING_CRITICAL` (or `COMPLETE`); open many apps |
| Doze / standby / background limits | `adb shell dumpsys battery unplug`, `adb shell dumpsys deviceidle force-idle` (undo: `unforce`, `dumpsys battery reset`); `adb shell am set-standby-bucket <pkg> rare`; `adb shell cmd appops set <pkg> RUN_ANY_IN_BACKGROUND ignore` (undo `allow`) |
| Permissions | `adb shell pm revoke <pkg> android.permission.POST_NOTIFICATIONS`; `adb shell appops set <pkg> SYSTEM_ALERT_WINDOW deny` (undo `allow`/`pm grant`) |
| Network | `adb shell svc wifi disable`, `adb shell svc data disable` (undo `enable`) |
| Notification channel deleted | Settings > App > Notifications, delete or turn off the channel; or `adb shell cmd notification` (A13+) |
| Release-only (R8, shrinking) | Build the release or a minified variant locally; check that signing config exists first |
| UI path | Drive it with a Maestro flow (below) or android-dev `input_tap` / `input_swipe` / `screen_ui_dump` |

Missing permission to send protected system broadcasts (`BOOT_COMPLETED`, `SCREEN_ON`, FCM `RECEIVE`) from the shell is normal. A protected broadcast sent from the shell is dropped silently: the receiver never runs and no process starts (no PID). Do not retry it.

### Cold start with no Activity (background process)
1. `adb shell am force-stop <pkg>`, then `adb logcat -c`.
2. Find an entry point the shell is allowed to fire: read the manifest for the receiver's `<intent-filter>` and use an **unprotected** action it also lists (for example `android.intent.action.QUICKBOOT_POWERON` or `com.htc.intent.action.QUICKBOOT_POWERON` on a boot receiver), or `adb shell am start-foreground-service -n <pkg>/<service>`, or `adb shell cmd jobscheduler run -f <pkg> <jobId>`.
3. Send it explicitly to the component: `adb shell am broadcast -n <pkg>/<receiver> -a <action>`.
4. Confirm the process started: `adb shell pidof <pkg>` and an `ActivityManager` start line. No PID means the trigger did not work, not that the app is fine.
5. Check logcat for `FATAL EXCEPTION` and `ANR in`, and the exit-info diff. Run 3 times.
6. Then launch the Activity in the same process (`monkey -p <pkg> -c android.intent.category.LAUNCHER 1`) and check that the deferred init runs.
7. Record the working action in project-notes.

### Other triggers worth trying
- Screen off at the wrong time: `KEYCODE_SLEEP` while a permission dialog, splash, or ad is showing, then `KEYCODE_WAKEUP`. Finds `IllegalStateException: Can not perform this action after onSaveInstanceState` and flows that never complete.
- Rotation, locale change and `always_finish_activities` during the same flows.

## 2. Maestro flows

Write `repro/flow.yaml` and run `maestro test repro/flow.yaml`, or use the Maestro MCP tools to inspect the hierarchy and run the flow.

```yaml
appId: com.example.app
---
- launchApp:
    clearState: false
- tapOn: "Settings"
- assertVisible: "Language"
- repeat:
    times: 5
    commands:
      - tapOn: "Vietnamese"
      - back
```

Keep flows short and robust: use text or ids from `screen_ui_dump`, and `extendedWaitUntil` for async screens.
After a successful fix, ask if the flow should move into the repo (for example `maestro/`) as a regression test.

## 2b. Regression matrix for a shared mechanism

When a fix touches a base class, a launcher, or a listener used by many screens:
1. Find every screen that uses it: `rg "<flag or API>"`, then read each screen's entry path.
2. Write a Maestro flow per screen (or one flow with sub-flows) under `.crash-kit/issues/<id>/repro/matrix/`. Each one opens the screen, triggers the mechanism (for example Back with an interstitial), and asserts the expected result.
3. Run all of them. Report `n/N` screens passed, name the ones that failed or could not be reached and why. Do not report a sample as the whole.
4. Ask before copying the flows into the repo as regression tests.

## 3. Detect the result

- Crash: `adb logcat -b crash -d`, or android-dev `log_crash_dump_for_app`. Look for `FATAL EXCEPTION` and the same exception type and top frames as the dossier.
- ANR:
  - `adb shell dumpsys activity exit-info <pkg>` shows `reason=6 (ANR)` with a description and a timestamp. Diff it against `exit-info-before.txt`.
  - Traces: android-dev `log_anr_traces`, or `adb bugreport repro/bugreport.zip` (contains `FS/data/anr/`).
  - On Android 11+, `exit-info` often includes the subject: `Input dispatching timed out`, `Broadcast of Intent`, `executing service`.
- Not crashed, but slow: logcat `Choreographer: Skipped N frames`, `Looper: Slow dispatch` (debug builds with `Looper.setMessageLogging`), StrictMode lines, `am start -W` times.
- Perfetto for main-thread timelines: follow the `android-profiler` skill (android-skills). Quick capture: `adb shell perfetto -o /data/misc/perfetto-traces/t.pftrace -t 15s sched freq am wm gfx view binder_driver dalvik`, then `adb pull`.

## 4. Record

`repro/result.md`:
- Status: `REPRODUCED n/N`, `NOT_REPRODUCED` (with what was tried), or `SKIPPED` (with the reason).
- Device, OS, variant, commit.
- Steps or commands; the flow file.
- Evidence files: logcat excerpt, exit-info diff, trace path, screenshot or video (android-dev `screen_record_start/stop`).

Time-box: at most 3 trigger strategies or about 20 minutes of device time. Then report `NOT_REPRODUCED` and continue with evidence-based fixing.
