---
name: anr-audit
description: Static scan of an Android codebase for ANR risks - main-thread I/O, binder calls, lock contention, heavy Application.onCreate and SDK init, receiver/service/foreground-service timing, and sync-barrier-leak view or WindowManager mutations off the main thread. Use before a release, or when Crashlytics ANRs have no stack data (nativePollOnce, "root cause unknown").
argument-hint: "[focus: startup | receivers | services | views | path] [--issue <id>]"
---

# crash-kit anr-audit

Input: `$ARGUMENTS`

## Method

1. Preflight: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/kit.cjs" check --offline --json`. If it is not ready, invoke `crash-kit:setup`.
2. If the `anr-audit-and-fix` skill (android-skills) is available, invoke it and follow its **Path A** (static risk audit). Its rule: a risk counts only when you prove both:
   - The executing thread is the main thread. Trace the callers when the thread depends on them.
   - The call blocks.
3. Add the kit's checks below. They come from `${CLAUDE_PLUGIN_ROOT}/references/anr-playbook.md` sections 4-5.
4. With `--issue <id>`, read `.crash-kit/issues/<id>/dossier.md` first and rank the findings by how well they match its evidence: process state, OS, breadcrumbs.

## Kit checks

- **Entry points**: list the components from the merged manifest (`app/build/intermediates/merged_manifests/**/AndroidManifest.xml` if built, or `./gradlew :app:process<Variant>MainManifest`):
  - Receivers and their actions.
  - Services and their FGS types.
  - Providers, including App Startup and SDK auto-initializers.
  - Jobs and workers.
  - `FirebaseMessagingService`.

  Mark the ones that run in background and so can cold-start the process.
- **Cold start cost**: read `Application.onCreate` and every initializer in call order. Flag SDK init, disk, crypto, binder and network on main: ads, billing (RevenueCat/BillingClient), attribution (AppsFlyer/Facebook), Remote Config fetch, DI graph. Check whether UI-only SDKs are initialized even for background starts.
- **Receivers**: work in `onReceive` on main; `goAsync()` without `finish()` in `finally`; dynamic receivers registered for `SCREEN_ON/OFF`, `USER_PRESENT`, `TIME_TICK`.
- **Services**: `startForeground()` called late or conditionally after `startForegroundService`; heavy `onCreate` or `onStartCommand`; notification built with heavy `RemoteViews`.
- **Sync barrier leak**: grep for view, adapter, binding or WindowManager calls inside `Dispatchers.IO`/`Default`, `Thread {}`, executors, `HandlerThread` handlers, `Timer`, and SDK callbacks that arrive off main. Overlay and lock-screen windows (`WindowManager.addView/updateViewLayout/removeView`) are high risk.
- **Main-thread blocking**: `runBlocking`, `Future.get`, `CountDownLatch.await`, `Thread.join`, `synchronized` blocks shared with background I/O, `SharedPreferences.commit` or big `apply` (`QueuedWork`), Room or SQLite queries, file I/O, `BitmapFactory.decode*` on main.
- **Binder bursts**: PackageManager queries, `getInstalledPackages`, `AdvertisingIdClient.getAdvertisingIdInfo`, and `ContentResolver` calls on main or in loops.

## Output

Write `.crash-kit/anr-audit-<date>.md`:
- Each confirmed risk: `file:line`, thread proof, block proof, ANR type it can cause, severity, fix.
- Probable and possible risks, in a separate list.
- Dismissed candidates, each with a one-line reason.
- When an issue id was given: the risks ranked by match to the issue's evidence.

Do not change code in this skill. Hand the chosen fixes to `crash-kit:fix`, or apply them after the user picks.
