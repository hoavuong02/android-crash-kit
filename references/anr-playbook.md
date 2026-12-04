# ANR playbook

Sources: developer.android.com "Diagnose and fix ANRs", Google `android/skills` `anr-audit-and-fix`,
StackOverflow 71478162 (ANR at `MessageQueue.nativePollOnce`), Crashlytics data observed in real apps.
If the `android-skills` plugin is installed, its `anr-audit-and-fix` skill is the primary method
(`references/trace_analysis_guide.md`, `risk_analysis_guide.md`, `anr_trace_report_template.md`).
This file adds what that skill lacks: Crashlytics-specific evidence, the "no stack data" path, and SDK hotspots.

## 1. Evidence rules

- Base every claim on evidence: a frame, a thread state, a process state, a breadcrumb, a distribution, or code you read.
- Classify every ANR as one of:
  - `APP_DEFECT`: the app's own code blocks the unresponsive thread (sync I/O, lock, heavy compute, binder in a loop, view threading violation, missing `finish()` or `startForeground()`).
  - `APP_RESOURCE_OVERLOAD`: the app is not "wrong" in one call but overloads the process: too much work at startup, too many SDK inits, GC churn, thread-pool starvation.
  - `EXTERNAL_BOTTLENECK`: device or system starvation (other process, I/O pressure, OEM bug). Propose **no** app code fix; propose monitoring only.
- Mark `Indeterminate (Delayed Snapshot)` when the main thread is idle and no other thread shows the block. Do not invent a cause.
- One ANR signature can hide several mechanisms. Check 3 to 5 events, not one.

## 2. ANR types and timeouts

| Type | Trigger | Timeout | Where to look |
| --- | --- | --- | --- |
| Input dispatch | No response to key/touch | 5 s | main thread |
| No focused window | Input arrives, window not drawn yet | 5 s | `onCreate`/`onResume`, slow first frame, activity started in background |
| Broadcast receiver | `onReceive` or `goAsync()` work not finished | fg 10 s (A14+: 10-20 s), bg 60 s (A14+: 60-120 s) | main thread, `goAsync` worker, app cold start |
| Execute service | `onCreate`/`onStartCommand`/`onBind` too slow | fg 20 s, bg 200 s | main thread, cold start |
| `startForegroundService` | `startForeground()` not called in time | 10 s (A12+ crashes with `ForegroundServiceDidNotStartInTimeException`) | service start path |
| Content provider | Provider publish at cold start, or client-set timeout | 10 s publish | binder thread with `ContentProvider$Transport.query`, `handleBindApplication` |
| Job service (A14+) | `onStartJob`/`onStopJob` do not return in time | system defined | main thread |

Cold start counts inside the timeout. A background broadcast or service that cold-starts the process
pays for `Application.onCreate`, every `ContentProvider`/App Startup initializer, and DI graph setup.
`ActivityThread.handleBindApplication` on the main thread means the ANR happened during cold start.

## 3. Reading a Crashlytics ANR dossier

1. `processState`: `BACKGROUND` on all events means no visible UI. Suspect a broadcast, a service, a job, or a cold start triggered by one. It is not an input ANR.
2. The blamed thread is the thread Crashlytics thinks is stuck, usually `main`. Read it top-down. The first `[APP]` frame is the entry point to fix. The frames above it show what is slow: SDK, I/O, lock, or binder.
3. Check the `Other notable threads` section:
   - A `BLOCKED` thread with app or SDK frames can hold the lock that `main` waits for.
   - A thread in `RUNNABLE` heavy work (`HeapTaskDaemon` busy points to GC) is a resource overload sign.
4. `Thread states` histogram: many `RUNNABLE` threads mean CPU contention.
5. `Blame frames (sampled)` identical over events means one mechanism. Different frames under one issue mean a generic grouping.
6. Distribution:
   - Concentration on one OEM or OS points to `EXTERNAL_BOTTLENECK` or an OEM-specific behaviour.
   - Low-end devices point to `APP_RESOURCE_OVERLOAD`.
   - A spike in one app version points to a regression: diff that release.
7. `rev` (git revision from `buildStamp`) is the exact source. Use `git show <rev>:<path>` before trusting line numbers.
8. Breadcrumbs: the last `screen_view` or `notification_receive` and the gap in minutes before the ANR. A long gap plus `BACKGROUND` means a background component, not the last screen.

## 4. Signature catalog

| Main-thread top frames | Mechanism | Fix |
| --- | --- | --- |
| `SharedPreferencesImpl$EditorImpl.commit`, `QueuedWork.waitToFinish` (in `handleStopActivity`, `handleServiceArgs`, `handlePauseActivity`) | Sync disk write; `apply()` flushed on lifecycle | Use DataStore, or move writes off main; avoid huge prefs files |
| `SQLiteConnection`, `RoomDatabase`, `File*Stream.read/write`, `FileInputStream`, `BitmapFactory.decode*` | Main-thread I/O | Move to `Dispatchers.IO`; precompute |
| `BinderProxy.transactNative`, `IPackageManager`, `getInstalledPackages`, `AccountManager`, `ContentResolver.query` | Binder IPC stall | Move off main; cache results |
| `waiting to lock` / state `BLOCKED` with holder tid | Lock contention or deadlock | Find holder thread work; shrink critical section; never wait on main |
| `handleBindApplication` > `Application.onCreate` > SDK `init/configure` | Heavy cold start | Lazy/deferred init, init off main where SDK allows, App Startup ordering |
| `DexFile`, `ClassLinker`, `art::DexFile::FindClassDef`, `OatFile` | Class loading/dex verification on cold start (low-end, first launch after update) | Reduce startup classes; Baseline Profiles; defer SDK class touch |
| `WebViewFactory.getProvider`, `WebViewChromiumFactoryProvider` | WebView first init on main (ads SDKs) | Pre-warm later, init ads after first frame |
| `MobileAds.initialize`, AppLovin/IronSource/Unity/Pangle/Mintegral init | Ads SDK init on main | Init on background thread (Google Mobile Ads allows), after first frame |
| RevenueCat `Purchases.configure`, `Ed25519Verify`, BillingClient `buildClient` | Billing SDK init (crypto, binder) on main at cold start | Defer to first need or background where the SDK allows; do not run in `Application.onCreate` for background starts |
| AppsFlyer `init/start`, Facebook `sdkInitialize`, `AdvertisingIdClient.getAdvertisingIdInfo` | Attribution SDK init, GAID binder | Defer; never call GAID on main |
| `Thread.join`, `CountDownLatch.await`, `Future.get`, `runBlocking` | Main waits on worker | Remove the wait; use callbacks/coroutines |
| `Object.wait` in `startForeground`/`NotificationManager` | Notification/FGS binder | Prepare notification early; avoid heavy RemoteViews |
| Compose `Recomposer`, `measure` loops, huge `LazyColumn` items | Heavy UI work | See `jetpack-compose-performance` (android-skills) |

## 5. "Root cause unknown" / `nativePollOnce` / main thread idle

Crashlytics shows `MessageQueue.nativePollOnce` with "Root cause for this ANR is unknown".
Sometimes it stores **no threads at all**. Then the main thread was idle when the dump was taken.
Do not dismiss these. They are often the biggest ANR cluster. Procedure:

1. Identify the ANR type with indirect evidence:
   - `processState` `BACKGROUND` on most events: a broadcast, service or job ANR.
   - `FOREGROUND`: input, or a sync barrier leak.
   - Play Console ANR clusters show the ANR subject, for example `Broadcast of Intent { act=... }`, `executing service ...`, or `Input dispatching timed out`. Ask the user for the Play Console cluster or export when available. It is the best evidence for this category.
   - Breadcrumbs: `notification_receive` before the ANR points to an FCM service or receiver. A long gap since the last `screen_view` points to a background component.
2. Enumerate background entry points from the merged manifest:
   - `<receiver>` actions such as `SCREEN_ON/OFF`, `USER_PRESENT`, `BOOT_COMPLETED`, `PACKAGE_*`, `TIME_SET`, alarms.
   - `<service>` entries, including FGS types.
   - `JobService`/WorkManager, `FirebaseMessagingService`, App Widgets.
   - SDK-declared receivers and services. Ads SDKs register `SCREEN_ON`/`USER_PRESENT` receivers. AdMob is known for this (issuetracker 230950647).

   For each entry point, trace what runs on main: cold start (`Application.onCreate`), `onReceive`, `onStartCommand`, the `startForeground` timing, and whether `goAsync().finish()` is always called.
3. Look for **sync barrier leaks**: View or WindowManager mutations off the main thread. Two threads racing `ViewRootImpl.scheduleTraversals` leak a barrier, and the main queue stops forever while it looks idle. Grep for:
   - `withContext(Dispatchers.IO|Default)` or `launch(Dispatchers.IO)` blocks that touch views, bindings, adapters, `notifyDataSetChanged`, `setImageBitmap`, `invalidate`, `requestLayout`.
   - `WindowManager.addView/updateViewLayout/removeView` from services or callbacks off the main thread. Lock-screen and overlay apps do this a lot.
   - SDK callbacks that arrive on background threads (billing, ads, network listeners, `FileObserver`, sensor/camera callbacks) and update UI directly.
   - `Thread {}`, `Executors`, `Handler(HandlerThread.looper)`, `Timer` touching views.
   - Lottie or animation updates from background threads.
4. Check delayed-snapshot causes:
   - GC pressure: many `HeapTaskDaemon`-busy events on low-RAM devices.
   - CPU starvation by other processes.
   - The block ended before the dump. These are `EXTERNAL_BOTTLENECK` or `Indeterminate` unless steps 2-3 find a defect.
5. Check known library versions:
   - FCM before 23.0.7 / 23.1.1 had broadcast-finish ANRs.
   - Old Play Services Ads and old WorkManager have known ANRs.

   Compare with the project's versions.
6. Output a ranked list of suspects with proof level (`confirmed`, `probable`, `possible`). Add instrumentation to confirm cheaply, then ask the user before adding it:
   - A Crashlytics custom key for the last background entry point (`ck_last_component`).
   - Timestamps on `onReceive` and `onStartCommand`.
   - `ApplicationExitInfo` reading on next start: `getHistoricalProcessExitReasons`, `REASON_ANR`, `getTraceInputStream()` uploaded as a non-fatal or log. On Android 11+ this gives the real ANR trace with the subject.

## 6. Fix patterns

- Move blocking work off main with coroutines (`Dispatchers.IO`/`Default`). Return to `Dispatchers.Main` only to touch UI.
- Startup: defer non-critical SDK init until after the first frame, or until first use. Skip UI-only SDK init when the process starts for a background component. Detect this with "no activity created yet" or the process importance. Never block `Application.onCreate` on network, crypto or billing.
- Receivers: keep `onReceive` under a few ms. Use `goAsync()` plus a background scope and always call `finish()` in `finally`. Or hand work to WorkManager.
- Services: call `startForeground()` first, before any heavy work, on every `onStartCommand` path.
- Views and WindowManager: only from the thread that owns the view root (main). Wrap SDK callbacks with `withContext(Dispatchers.Main)` or `Handler(Looper.getMainLooper())`.
- Locks: never hold a lock the main thread needs while doing I/O. Prefer immutable snapshots or message passing.

## 6a. Before moving SDK init off main or out of `Application.onCreate`

An init that moves later or to another thread breaks code that assumes it already ran. Scan first:
1. List every use of the SDK (`rg "<SdkClass>|<SdkPackage>"`).
2. Flag uses that run **before** the new init point: Activity/Fragment constructors, field initializers, `init {}` blocks, `by lazy` read at construction, `registerForActivityResult` launchers in base classes, `ContentProvider`s, `Application.attachBaseContext`, Koin/Hilt modules created eagerly.
3. For each flagged use, pick one: init lazily at that point (an idempotent `ensureInitialized()` that is safe on main), move the use later, or keep the init where it is.
4. Detect shared-base-class hazards: one `BaseActivity` constructor can touch every screen.
5. After the change, launch the app cold. A crash on launch means a missed use: revert that attempt and record it in project-notes.
6. Background-only starts (receiver, service, FCM) skip Activity-bound init now. Say which SDKs lose events in that case (analytics, attribution, ads) and get the user's decision.

## 7. Verify an ANR fix

- Reproduce the trigger, for example a background cold start through the same component (see `repro-playbook.md`). Compare main-thread time before and after with logcat timestamps, `am start -W`, or Perfetto (android-profiler skill).
- Debug build with StrictMode `detectDiskReads/Writes/Network` and `penaltyLog` shows remaining main-thread I/O.
- `adb shell dumpsys activity exit-info <pkg>` must show no new `ANR` exit after the scenario.
- The final proof is Crashlytics after release. Watch the issue on the new version, and close it only after the fixed version has real traffic.
