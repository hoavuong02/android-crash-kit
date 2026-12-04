# Crash playbook (FATAL and NON_FATAL)

Method, based on the Firebase Crashlytics investigation guide:

1. Understand the code area first.
2. Read the exception chain bottom-up. The last `Caused by` is usually the real failure.
3. Find the first `[APP]` frame, then read the code at the event's git revision.
4. List at most 5 candidate causes.
5. Critique each candidate against the evidence: frames, device and OS distribution, process state, breadcrumbs, custom keys.
6. Pick one cause, or state that the data is insufficient. Never guess a fix for insufficient data. Propose instrumentation instead.

Fault classes:
- `APP_DEFECT`: the app's own code is wrong.
- `LIBRARY_DEFECT`: the fault is in a dependency. Name it with its version.
- `PLATFORM_OEM`: the OS or a device maker causes it. Check distribution: one OEM or one OS version.
- `BUILD_CONFIG`: R8, resource shrinking, split APKs, manifest.
- `INSUFFICIENT_DATA`: the evidence does not support a cause.

## Common Android crash classes

| Exception / message | Usual cause | Repro idea | Fix pattern |
| --- | --- | --- | --- |
| `NullPointerException`, `UninitializedPropertyAccessException` (lateinit) | State lost after process death; singleton initialized only in Splash; view binding used after `onDestroyView` | Background the app, `adb shell am kill <pkg>`, reopen from recents; enable "Don't keep activities" | Restore from `SavedStateHandle`/disk; null-safe access; clear binding in `onDestroyView` and stop collectors with `repeatOnLifecycle` |
| `IllegalStateException: Can not perform this action after onSaveInstanceState` | Fragment transaction or dialog show after state save (async callback) | Trigger the async path, then press Home quickly | `commitAllowingStateLoss` only when safe; check `lifecycle.currentState`; use `repeatOnLifecycle` |
| `IllegalStateException: Fragment X not associated with a fragment manager` / `not attached to a context` | `dismiss()` or `requireContext()` on a fragment no longer added | Dismiss twice; callback after close | Guard with `isAdded`; `dismissAllowingStateLoss()`; cancel callbacks in `onDestroyView` |
| `WindowManager$BadTokenException` | Dialog or popup shown for a finishing or destroyed activity; overlay window without permission | Finish the activity during an async callback; revoke overlay permission | Check `!isFinishing && !isDestroyed`; for overlays check `Settings.canDrawOverlays` |
| `IllegalArgumentException: View not attached to window manager` | `dismiss()` after the window is gone | Rotate or kill during a dialog | Guard; use `DialogFragment` |
| `Resources$NotFoundException` in `inflate` | Missing split APK (sideloaded or shared APK); resource removed by `shrinkResources` while accessed by name/`getIdentifier`; drawable/font only in a qualifier folder; vector or font issue on old APIs | Install a universal APK without the needed splits, or test a release build with shrinking on | Play missing-splits protection; `tools:keep` in `res/raw/keep.xml`; add default-qualifier resources |
| `RemoteServiceException$CannotPostForegroundServiceNotificationException: Bad notification for startForeground` | Notification channel missing or deleted, invalid small icon (colored, adaptive or vector issue on some OEMs), custom `RemoteViews` that fail to inflate | Delete the channel in system settings; test on the same OEM/OS | Create the channel before every `startForeground`; monochrome PNG/vector small icon; validate RemoteViews |
| `ForegroundServiceStartNotAllowedException` (A12+) | FGS started from background without an exemption | Start the path with the app in background | Start from an allowed context; use WorkManager expedited work; handle the exception |
| `ForegroundServiceDidNotStartInTimeException` (A12+) | `startForeground` not called within 10 s | Slow `onCreate` in the service | Call `startForeground` first |
| `MissingForegroundServiceTypeException`, `SecurityException` about FGS type (A14+) | FGS type not declared or permission missing | Run on A14+ | Declare `foregroundServiceType` and its permission |
| `SecurityException` (permission) | `POST_NOTIFICATIONS`, `SYSTEM_ALERT_WINDOW`, media permissions revoked | `adb shell pm revoke` / `appops set ... deny` | Check before use; handle denial |
| `OutOfMemoryError`, `Canvas: trying to draw too large bitmap` | Full-size bitmap decode (wallpapers, images); leaks | Open large images on a low-RAM device; repeat screens | Downsample (`inSampleSize`, Glide/Coil size); recycle caches; LeakCanary |
| `TransactionTooLargeException` | Big Bundle in saved state or Intent extras (bitmaps, lists) | Background with large state | Pass ids/URIs; keep state small |
| `IndexOutOfBoundsException: Inconsistency detected` (RecyclerView) | Adapter data changed off main or without notify | Fast updates while scrolling | Use `ListAdapter`/DiffUtil on main |
| `ConcurrentModificationException` | Shared mutable list across threads | Stress concurrent updates | Immutable snapshots, confinement to one thread |
| `ClassNotFoundException`, `NoSuchMethodError`, serialization missing fields (release only) | R8 removed or renamed code used by reflection | Release build locally (`minifyEnabled`) | Keep rules; check with the `r8-analyzer` skill |
| `DeadObjectException`, `DeadSystemException`, `CannotDeliverBroadcastException` | System process died or system bug | Rarely reproducible | Usually `PLATFORM_OEM`; catch where the API allows |
| Native `SIGSEGV`/`SIGABRT` in `libwebviewchromium`, `libhwui`, ads/vendor libs | WebView/GPU/vendor bug or memory corruption | Same device model | Often external; upload NDK symbols (`nativeSymbolUploadEnabled`); update the SDK |
| Coroutine crash in `lifecycleScope.launch` | Uncaught exception; work continues after the view is destroyed | Leave the screen during work | `repeatOnLifecycle`, `viewLifecycleOwner`, `CoroutineExceptionHandler` where right |

## Checks that often decide the cause

- `git show <rev>:<file>`: the event's revision can differ from HEAD.
- Is the crash only in release? Then suspect R8 or resource shrinking, and reproduce with a release-like build.
- Is it only on one OEM or OS? Then read the OEM behaviour before changing code.
- Is it only after an app update? Then suspect a stale cache or a data migration.
- Does it happen during cold start in background (`processState` `BACKGROUND`)? Then check the receivers and services that started the process.
- `NON_FATAL` issues are caught exceptions that the app logged. Decide if the log is useful or if it is noise to remove.
