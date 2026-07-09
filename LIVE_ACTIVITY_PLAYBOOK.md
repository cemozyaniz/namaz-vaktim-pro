# Live Activity & APNs Architecture Playbook

> **A production-grade reference guide for building persistent iOS Live Activities
> with APNs push-to-update, cross-process data sharing, and heartbeat-backed
> survival. Extracted from the [Flowy Budget](https://flowybudget.com) app.**

---

## Table of Contents

1. [Introduction & Problem Statement](#1-introduction--problem-statement)
2. [Architecture Overview](#2-architecture-overview)
3. [Part 1: Cross-Process Type Identity](#3-part-1-cross-process-type-identity)
4. [Part 2: Data Write Decoupling](#4-part-2-data-write-decoupling)
5. [Part 3: APNs Heartbeat & staleDate Alignment](#5-part-3-apns-heartbeat--staledate-alignment)
6. [Part 4: App Lifecycle Restoration](#6-part-4-app-lifecycle-restoration)
7. [Part 5: State Synchronization](#7-part-5-state-synchronization)
8. [Part 6: Token Cleanup & Error Handling](#8-part-6-token-cleanup--error-handling)
9. [Common Pitfalls](#9-common-pitfalls)
10. [Complete Implementation Checklist](#10-complete-implementation-checklist)
11. [Appendices](#11-appendices)

---

## 1. Introduction & Problem Statement

### 1.1 What This Guide Covers

This playbook documents every moving part of a production-grade Live Activity
system — one that stays alive behind a device's Lock Screen via periodic APNs
heartbeats, survives app termination and device reboot, supports remote updates
from widget extensions, and synchronises premium/currency state without race
conditions.

Apple's documentation covers each piece individually. This guide connects them
into a single end-to-end architecture that has been proven in the App Store.

### 1.2 The Six Problems You Will Face

| # | Problem | Solved In |
|---|---------|-----------|
| 1 | **Cross-process Swift type identity** — Duplicated `ActivityAttributes` in the widget extension cause silent push-decoding failures. | [Part 1](#3-part-1-cross-process-type-identity) |
| 2 | **Widget extension cannot update the Live Activity** — Only the process that called `Activity.request()` can call `Activity.update()`. | [Part 2](#4-part-2-data-write-decoupling) |
| 3 | **Live Activities expire at their `staleDate`** — Without periodic updates, iOS dismisses the activity from the Lock Screen. | [Part 3](#5-part-3-apns-heartbeat--staledate-alignment) |
| 4 | **iOS may kill the activity while the app is backgrounded** — Memory pressure, swipes, or reboots terminate the activity silently. | [Part 4](#6-part-4-app-lifecycle-restoration) |
| 5 | **State changes must reach the activity and the heartbeat atomically** — A purchase that isn't synced to the backend will be reverted on the next heartbeat. | [Part 5](#7-part-5-state-synchronization) |
| 6 | **Dead push tokens waste APNs quota** — Tokens outlive activities, devices, and app installs unless explicitly cleaned up. | [Part 6](#8-part-6-token-cleanup--error-handling) |

### 1.3 Reference Implementation

The code snippets in this guide come from **Flowy Budget**, a dual-platform
(iOS + Android) budget tracker. The iOS app is written in SwiftUI with SwiftData,
the widget extension uses WidgetKit + AppIntents, and the backend is a Node.js
Express server.

**Source files referenced throughout:**

| File | Purpose |
|------|---------|
| `CostGuardShared/CostGuardActivityAttributes.swift` | Shared `ActivityAttributes` type |
| `CostGuard/LiveActivityManager.swift` | Live Activity lifecycle, push tokens, state sync |
| `CostGuard/AppLifecycleManager.swift` | Foreground restoration logic |
| `CostGuard/CostGuardApp.swift` | App init wiring, `scenePhase` observer |
| `CostGuard/BackgroundRefreshHandler.swift` | `BGAppRefreshTask` handler and chaining |
| `CostGuard/PushTokenService.swift` | Backend HTTP client (register/update/unregister) |
| `CostGuard/StoreKitManager.swift` | Premium state propagation |
| `CostGuardWidgetExtension/QuickAddIntent.swift` | Widget AppIntent with 4-layer fallback |
| `backend/server.js` | Node.js heartbeat server, APNs HTTP/2 |
| `CostGuard.xcodeproj/project.pbxproj` | Framework target & build settings |

---

## 2. Architecture Overview

### 2.1 System Diagram

```
┌──────────────────────────────────┐        ┌──────────────────────────────┐
│           iOS Device             │        │       Backend Server         │
│                                  │        │                              │
│  ┌────────────────────────┐      │  APNs  │  ┌────────────────────────┐  │
│  │    Main App Process    │      │◄───────┼──│  POST /register-token  │  │
│  │                        │      │        │  │  POST /update-activity │  │
│  │  LiveActivityManager   │──────┼────────┼──│  POST /unregister-token│  │
│  │    .startActivity()    │      │        │  │  GET  /health          │  │
│  │    .updateActivity()   │      │        │  └───────────┬────────────┘  │
│  │    .endActivity()      │      │        │              │               │
│  │    .syncToBackend()    │      │        │  ┌───────────▼────────────┐  │
│  │                        │      │        │  │   Token Store (Map)    │  │
│  │  AppLifecycleManager   │      │        │  │   {token, platform,    │  │
│  │    .handleForeground() │      │        │  │    lastContentState,   │  │
│  │    .restartActivity()  │      │        │  │    isSandbox}          │  │
│  │                        │      │        │  └───────────┬────────────┘  │
│  │  StoreKitManager       │      │        │              │               │
│  │    .onPremiumChanged   │      │        │  ┌───────────▼────────────┐  │
│  │                        │      │        │  │  Heartbeat (30 min)    │  │
│  │  BackgroundRefresh     │      │        │  │  sendHeartbeats()      │  │
│  │    .handleTask()       │      │        │  │  → sendAPNsPush()      │  │
│  └───────────┬────────────┘      │        │  │  → sendFCMPush()       │  │
│              │                   │        │  └───────────┬────────────┘  │
│  ┌───────────▼────────────┐      │        │              │               │
│  │  CostGuardShared       │      │        │  ┌───────────▼────────────┐  │
│  │  (Embedded Framework)  │      │        │  │  APNs HTTP/2 Pool      │  │
│  │  ActivityAttributes    │      │        │  │  sandbox + production  │  │
│  └───────────┬────────────┘      │        │  │  Serial queue per host │  │
│              │                   │        │  │  JWT provider token    │  │
│  ┌───────────▼────────────┐      │        │  │  Retry + backoff       │  │
│  │  Widget Extension      │      │        │  └────────────────────────┘  │
│  │  QuickAddIntent        │      │        │                              │
│  │  LiveActivity Widget   │      │        └──────────────────────────────┘
│  └───────────┬────────────┘      │
│              │                   │
│  ┌───────────▼────────────┐      │
│  │  Shared App Group      │      │
│  │  group.com.cosa.       │      │
│  │    CostGuard           │      │
│  │                        │      │
│  │  CostGuard.sqlite      │      │
│  │  pushToken.txt         │      │
│  │  UserDefaults (suite)  │      │
│  └────────────────────────┘      │
└──────────────────────────────────┘
```

### 2.2 Data Flow: The Three Update Paths

**Path A — Local (Main App Process)**
: The main app calls `Activity.update()` directly. Used when the user adds a
transaction in-app, changes settings, or purchases premium. Fastest path, always
reliable.

**Path B — APNs Push-to-Update (Backend → APNs → Widget Extension)**
: The backend sends a silent push with `apns-push-type: liveactivity`. iOS
delivers the `content-state` payload directly to the widget extension, which
re-renders without waking the main app. Used by the heartbeat and as a
best-effort fallback from the widget extension's `QuickAddIntent`.

**Path C — BGAppRefreshTask (Widget Extension → System → Main App)**
: The widget extension submits a `BGAppRefreshTaskRequest`. The system launches
the main app process in the background, which reads the latest SwiftData and
calls `Activity.update()`. The most reliable cross-process mechanism.

### 2.3 Key Terminology

| Term | Definition |
|------|-----------|
| `ActivityAttributes` | Immutable, static properties set when the activity is created (e.g. `monthlyIncome`). |
| `ContentState` | Mutable, dynamic state updated via `Activity.update()` or APNs push. Must be `Codable & Hashable`. |
| `staleDate` | The wall-clock time after which iOS dismisses the activity if no update arrives. Set on every `ActivityContent`. |
| `pushType: .token` | Parameter on `Activity.request()` that requests an APNs push token for this activity. |
| `Activity.pushTokenUpdates` | An `AsyncSequence<Data>` that yields the device-specific push token for APNs push-to-update. |
| `apns-push-type: liveactivity` | The HTTP/2 header that tells APNs to route the push to the widget extension, not the main app. |
| `apns-priority: 5` | Required priority for Live Activity pushes. Priority 10 is for user-visible alerts and will be rejected. |
| **Provider Token (JWT)** | A signed JWT (ES256) that authenticates the backend server to APNs. Different from the device push token. |
| `BGAppRefreshTask` | A system-scheduled background task that launches the main app process to perform work. |

---

## 3. Part 1: Cross-Process Type Identity

### The Problem

Your `ActivityAttributes` type is read by **two separate processes**:

1. The **main app process**, which creates the activity via `Activity.request()`.
2. The **widget extension process**, which renders the activity UI and decodes
   incoming APNs push payloads.

If you define the struct in both targets (or compile the same source file into
each target), Swift produces **two distinct types with identical shapes but
different internal type identifiers**. When an APNs push arrives, the widget
extension cannot match the incoming `content-state` against a type it does not
"own." **Push updates fail silently — the Dynamic Island shows stale data
forever.**

### The Solution

Place `ActivityAttributes` in a separate **embedded framework target** that both
the main app and widget extension link. The framework is compiled once; both
processes see the same type.

#### Source: `CostGuardShared/CostGuardActivityAttributes.swift`

```swift
import ActivityKit

/// Shared attributes type used by both the main app and widget extension
/// via the CostGuardShared framework.
public struct CostGuardActivityAttributes: ActivityAttributes {

    /// Dynamic state that can be updated while the Live Activity is running.
    public struct ContentState: Codable, Hashable {
        public var dailyBudgetRemaining: Double
        public var spentToday: Double
        public var statusColor: String
        public var isGoalMode: Bool
        public var goalTitle: String
        public var goalSaved: Double
        public var goalTarget: Double
        public var currencyCode: String
        public var presetAmounts: [Double]
        public var isPremium: Bool
        public var isSpendOnlyMode: Bool

        public init(dailyBudgetRemaining: Double, spentToday: Double,
                    statusColor: String, /* ... */) {
            // ...
        }
    }

    /// Fixed attributes set when the activity is started.
    public var monthlyIncome: Double
    public var dailyBudget: Double
}
```

Key points:
- The struct and its nested `ContentState` are marked `public`.
- The file's **target membership is the framework target only** — it must NOT
  also be a member of the main app or extension target.
- Import it with `import CostGuardShared` in both the main app and extension.

### Setting Up the Embedded Framework

#### Step 1: Create the Framework Target

In Xcode: **File → New → Target → Framework**. Name it (e.g. `YourAppShared`).
Set the minimum deployment target to match your app.

#### Step 2: Move ActivityAttributes.swift

Drag `ActivityAttributes.swift` into the framework group in the Project
Navigator. In the File Inspector (right sidebar), ensure **only the framework
target** is checked under Target Membership. Uncheck the main app and extension
targets.

#### Step 3: Link to the Main App

1. Select the main app target → **General → Frameworks, Libraries, and Embedded Content**.
2. Add the framework, set **Embed** to **"Embed & Sign"**.

In the Build Phases, the Embed Frameworks phase sets:
```
ATTRIBUTES = (CodeSignOnCopy, RemoveHeadersOnCopy)
```

The runpath search path for the main app:
```
LD_RUNPATH_SEARCH_PATHS = @executable_path/Frameworks
```

#### Step 4: Link to the Widget Extension

The widget extension does **not** embed the framework — it finds it in the
parent app bundle at runtime. The key build settings:

```
FRAMEWORK_SEARCH_PATHS = $(inherited) $(BUILT_PRODUCTS_DIR)
LD_RUNPATH_SEARCH_PATHS = $(inherited) @executable_path/Frameworks @executable_path/../../Frameworks
```

The `../../Frameworks` path is critical. The extension lives at:
```
CostGuard.app/PlugIns/WidgetExtension.appex/
```
And the framework is at:
```
CostGuard.app/Frameworks/CostGuardShared.framework/
```
The `../..` navigates from the `.appex` bundle up to the `.app` bundle, then
into `Frameworks/`.

### What Goes in the Framework vs. What Gets Compiled Per-Target

| Location | Contents | Why |
|----------|----------|-----|
| **Embedded Framework** | `ActivityAttributes` | Must have one type identity across processes. |
| **Shared source (per-target)** | `BudgetCalculator`, `CurrencyBanknotes`, SwiftData models | These produce the same *values* but their type identity is irrelevant — they never cross process boundaries. |

**Rule of thumb**: If a type is passed to `Activity.request()`, `Activity.update()`,
or deserialized from an APNs push, it must live in the framework. Everything else
can be shared source.

### Verifying the Setup

To confirm both processes see the same type, add this debug line in both the
main app and the widget extension:

```swift
print(String(reflecting: Activity<CostGuardActivityAttributes>.self))
```

The output should be identical — same module name, same type name. If you see
different module prefixes (e.g. `CostGuard.CostGuardActivityAttributes` vs.
`CostGuardWidgetExtension.CostGuardActivityAttributes`), the framework linking
is broken.

### Why Alternatives Don't Work

- **Defining `ActivityAttributes` in both targets**: Each target gets its own
  Swift type. APNs push decoding fails. There is no compiler warning — only
  silent runtime failure.
- **Using a Swift Package instead of embedded framework**: Possible, but SPM
  adds dependency resolution complexity. The embedded framework is simpler for
  the common case of a single shared type.
- **Using `typealias` to re-export**: A `typealias` does not create a new type,
  but each target still compiles its own copy of the aliased type, producing
  distinct runtime types.

---

## 4. Part 2: Data Write Decoupling

### The Problem

Your widget extension's `AppIntent` (triggered by a Dynamic Island button tap)
needs to update the Live Activity after writing data. But **only the process that
created the Live Activity can call `Activity.update()` on it.** Widget extensions
run in a separate process — even though they can *see* activities via
`Activity.activities`, calling `.update()` silently fails.

The extension **can** read and write SwiftData (via a shared App Group SQLite
file), but it **cannot** update the Live Activity UI directly.

### The Solution

A four-layer fallback strategy. Each layer is progressively less immediate but
more reliable.

#### Layer 1: BGAppRefreshTask (Primary)

After writing to SwiftData, the intent submits a `BGAppRefreshTaskRequest`. The
system launches the main app in the background, which runs
`BackgroundRefreshHandler` and calls `Activity.update()`.

**Source: `QuickAddIntent.swift:103-111`**

```swift
// Submit an immediate background task. The system launches the main app
// process, which runs BackgroundRefreshHandler and updates the Live Activity
// via Activity.update(). Most reliable cross-process mechanism.
let request = BGAppRefreshTaskRequest(
    identifier: "com.cosa.CostGuard.liveactivity-refresh"
)
request.earliestBeginDate = Date() // ASAP
do {
    try BGTaskScheduler.shared.submit(request)
} catch {
    // Fall through — still try APNs push below
}
```

#### Layer 2: APNs Push-to-Update (Best-Effort Network Fallback)

The intent reads the push token from the shared App Group file and sends an
update request to the backend's `/update-activity` endpoint.

**Source: `QuickAddIntent.swift:120-199`**

```swift
// Read push token from shared file first (most reliable cross-process),
// fall back to UserDefaults.
let pushToken: String? = {
    if let containerURL = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupID
    ) {
        let tokenFileURL = containerURL.appendingPathComponent("pushToken.txt")
        if let token = try? String(contentsOf: tokenFileURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
            return token
        }
    }
    return UserDefaults(suiteName: appGroupID)?
        .string(forKey: "liveActivityPushToken")
}()

// ... construct contentState dictionary, send POST to /update-activity
```

This is best-effort: the widget extension may have constrained networking, and
`URLSession` from an extension has a limited execution budget.

#### Layer 3: `needsLiveActivityUpdate` Flag (Tertiary Fallback)

**Source: `QuickAddIntent.swift:116`**

```swift
UserDefaults(suiteName: appGroupID)?
    .set(true, forKey: "needsLiveActivityUpdate")
```

Checked in `BackgroundRefreshHandler.handleTask()` on the next scheduled refresh:

**Source: `BackgroundRefreshHandler.swift:87-91`**

```swift
let needsUpdate = UserDefaults(suiteName: "group.com.cosa.CostGuard")?
    .bool(forKey: "needsLiveActivityUpdate") ?? false
if needsUpdate {
    UserDefaults(suiteName: "group.com.cosa.CostGuard")?
        .set(false, forKey: "needsLiveActivityUpdate")
}
```

Cost: up to ~15 minutes of staleness. Acceptable because Layers 1 and 2 cover
the vast majority of cases.

#### Layer 4: Foreground Restoration (Final Safety Net)

If the user brings the app to the foreground before any background mechanism
fires, `AppLifecycleManager.handleForegroundTransition()` detects the missing
activity and restarts it with the latest data. Covered in detail in [Part 4](#6-part-4-app-lifecycle-restoration).

### BGTaskScheduler Setup Checklist

1. **Info.plist** — Add `BGTaskSchedulerPermittedIdentifiers` array with your
   task identifier, and `UIBackgroundModes` array with `fetch`.

2. **App init** — Register and schedule the first task:

**Source: `CostGuardApp.swift:40-42`**

```swift
init() {
    BackgroundRefreshHandler.register()
    BackgroundRefreshHandler.schedule()
    // ...
}
```

3. **Handler chains itself** — At the end of each execution, schedule the next:

**Source: `BackgroundRefreshHandler.swift:32-42`**

```swift
static func schedule() {
    let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
    request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
    do {
        try BGTaskScheduler.shared.submit(request)
    } catch {
        print("Failed to schedule task: \(error)")
    }
}
```

### Why the Widget Extension Can't Update Directly

```swift
// This COMPILES from the widget extension:
if let activity = Activity<MyAttributes>.activities.first {
    await activity.update(newContent) // SILENTLY FAILS
}
```

`Activity.update()` checks the creating PID internally. From a different process,
the call returns without error but does nothing. There is no compiler warning
and no runtime log. **The only path is to wake the main app process.**

### Why Alternatives Don't Work

| Approach | Why It Fails |
|----------|-------------|
| Calling `Activity.update()` from extension | Silent no-op — wrong process. |
| Darwin notifications (`CFNotificationCenter`) | Unreliable when app is suspended. |
| File-system watch (`DispatchSource`) | Requires app to be running. |
| XPC between extension and main app | Requires main app to be running; unreliable in background. |

---

## 5. Part 3: APNs Heartbeat & staleDate Alignment

### The Problem

A Live Activity automatically expires and disappears from the Lock Screen when
its `staleDate` passes without an update. If the app is in the background or
terminated, it cannot call `Activity.update()`. The **only way** to keep the
activity alive while the app is not running is to send silent push updates via
APNs, which iOS delivers directly to the widget extension without waking the
main app.

### 5.1 staleDate Mechanics

`staleDate` is set on every `ActivityContent` passed to `.request()` or `.update()`.

**Source: `LiveActivityManager.swift:157-159`**

```swift
let content = ActivityContent(
    state: contentState,
    staleDate: Date().addingTimeInterval(staleDateInterval)
)
```

Where `staleDateInterval = 1 * 3600` (one hour).

When `staleDate` is reached without a new update, iOS dismisses the activity.
You must push an update **before** this deadline elapses.

### 5.2 Heartbeat Interval Math

```
staleDate = 1 hour
heartbeat  = 30 minutes

  t=0      t=30m     t=60m     t=90m
  │────────│─────────│─────────│
  │        │         │         │
  ├─ push ─├─ push ──┤ stale   │
  │        │         │ (if 2   │
  │        │         │  missed)│
           │         │         │
           └─ 1 missed push ───┘ ← survives
```

The formula: **staleDate = 2 × heartbeat interval**.

This gives you two full heartbeat attempts before the activity goes stale,
surviving one missed push (network blip, server restart, rate limit, etc.).

If you set `staleDate == heartbeat`, a single missed push kills the activity.

### 5.3 Backend API Surface

All protected endpoints require an `X-API-Key` header matching the
`PUSH_API_SECRET` environment variable.

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/register-token` | POST | Store a push token with optional initial `contentState`. |
| `/update-activity` | POST | Push a `contentState` update to a specific device. |
| `/unregister-token` | POST | Remove a token so heartbeats stop immediately. |
| `/health` | GET | Token counts by platform, APNs host, FCM status. |

### 5.4 Token Store Design

**Source: `server.js:102-105`**

```js
// In-memory store. Replace with Redis / DB in production.
// Each entry: { pushToken, platform, activityId, registeredAt,
//               lastSeen, isSandbox, lastContentState }
const tokenStore = new Map();
```

Each token entry includes `lastContentState` — the most recently known
`ContentState` for that device. The heartbeat replays this state on every push.

> **Note**: The in-memory store does not survive server restarts. All clients
> must re-register after a deploy. For production, replace with Redis with a
> TTL index (see [Part 6](#86-production-hardening)).

### 5.5 The Heartbeat Loop

**Source: `server.js:278-350`**

```js
const HEARTBEAT_INTERVAL_MS = 1000 * 60 * 30; // 30 min

async function sendHeartbeats() {
  const tokens = Array.from(tokenStore.entries());
  if (tokens.length === 0) return;

  let sent = 0, failed = 0;
  for (const [pushToken, entry] of tokens) {
    if (!entry.lastContentState) continue; // Skip tokens with no state

    try {
      if (entry.platform === 'fcm') {
        await sendFCMPush(pushToken, entry.lastContentState);
      } else {
        await sendAPNsPush(pushToken, entry.lastContentState, 'update');
      }
      sent++;
    } catch (err) {
      failed++;
    }
  }
}

// Fire 5s after startup, then every 30 minutes
setTimeout(() => sendHeartbeats(), 5000);
setInterval(sendHeartbeats, HEARTBEAT_INTERVAL_MS);
```

The initial 5-second-delayed run catches any activities that went stale while
the server was down.

### 5.6 APNs HTTP/2 Connection Management

Two separate connection pools — one for sandbox, one for production. Each has
its own serial queue to prevent overwhelming the HTTP/2 session with concurrent
streams.

**Source: `server.js:362-400`**

```js
const APNS_SANDBOX_HOST = 'api.sandbox.push.apple.com';
const APNS_PRODUCTION_HOST = 'api.push.apple.com';

const apnsClients = {};   // one HTTP/2 session per host
const pushQueues = {};    // one serial promise chain per host

function getAPNsClient(sandbox) {
  const host = sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
  if (apnsClients[host] && !apnsClients[host].closed) return apnsClients[host];
  apnsClients[host] = http2.connect(`https://${host}:443`);
  apnsClients[host].on('error', () => { delete apnsClients[host]; });
  apnsClients[host].on('close', () => { delete apnsClients[host]; });
  return apnsClients[host];
}

function enqueuePush(sandbox, fn) {
  const host = sandbox ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
  if (!pushQueues[host]) pushQueues[host] = Promise.resolve();
  return pushQueues[host] = pushQueues[host].then(fn, fn);
}
```

When a stream times out, the entire session is destroyed so subsequent requests
don't pile up on a broken connection:

**Source: `server.js:577-580`**

```js
const timer = setTimeout(() => {
  destroyAPNsClient(sandbox);
  finish(new Error('APNs request timed out after 10s'));
}, 10000);
```

### 5.7 APNs Push Request Anatomy

**Source: `server.js:508-588`**

```js
const req = client.request({
  ':method': 'POST',
  ':path': `/3/device/${pushToken}`,
  'authorization': `bearer ${providerToken}`,
  'apns-push-type': 'liveactivity',   // Routes to widget extension
  'apns-topic': TOPIC,                // com.cosa.CostGuard.push-type.liveactivity
  'apns-priority': '5',               // Required for Live Activities
  'content-length': Buffer.byteLength(payload).toString()
});
```

Payload format:

```json
{
  "aps": {
    "timestamp": 1752086400,
    "event": "update",
    "content-state": {
      "dailyBudgetRemaining": 50.0,
      "spentToday": 12.34,
      "statusColor": "green",
      "currencyCode": "USD",
      "presetAmounts": [5, 10, 20, 50],
      "isPremium": false,
      "isGoalMode": false,
      "goalTitle": "",
      "goalSaved": 0,
      "goalTarget": 0
    }
  }
}
```

> **Critical**: There must be NO `alert`, `sound`, or `badge` keys. This is a
> silent update that goes directly to the widget extension. Including these keys
> causes the push to be treated as a user-visible notification instead.

### 5.8 JWT Provider Token (APNs Authentication)

**Source: `server.js:432-471`**

```js
function generateProviderToken() {
  const now = Math.floor(Date.now() / 1000);

  // Reuse cached token for 30 min to avoid TooManyProviderTokenUpdates
  if (cachedProviderToken && now < cachedProviderTokenExpiry) {
    return cachedProviderToken;
  }

  const privateKey = fs.readFileSync(APNS_KEY_PATH, 'utf8');
  const token = jwt.sign(
    { iss: APNS_TEAM_ID, iat: now },
    privateKey,
    {
      algorithm: 'ES256',
      header: { alg: 'ES256', kid: APNS_KEY_ID }
    }
  );

  cachedProviderToken = token;
  cachedProviderTokenExpiry = now + 1800; // 30 min
  return token;
}
```

- Algorithm: **ES256**
- Claims: `iss` (Team ID), `iat` (issued-at)
- Header: `kid` (Key ID from Apple Developer)
- Signed with the `.p8` private key
- Cached for 30 minutes to avoid Apple's `TooManyProviderTokenUpdates` rate limit
- JWT naturally expires after ~1 hour; the cache ensures regeneration before expiry

### 5.9 APNs Environment Selection

**iOS side — `PushTokenService.swift:21-27`:**

```swift
static var isSandboxBuild: Bool {
    #if DEBUG
    return true
    #else
    return false
    #endif
}
```

**Backend side — `server.js:603-604`:**

```js
const entry = tokenStore.get(pushToken);
const sandbox = entry ? entry.isSandbox : DEFAULT_SANDBOX;
```

Each token stores its environment at registration. The backend routes pushes to
the correct APNs host per-token.

### 5.10 Retry Logic

**Source: `server.js:601-643`**

```js
async function sendAPNsPush(pushToken, contentState, event, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await doAPNsPush(pushToken, payload, providerToken, sandbox);
      return; // Success
    } catch (err) {
      // Don't retry permanent errors (410, BadDeviceToken)
      if (err.message.includes('410') ||
          err.message.includes('BadDeviceToken')) {
        throw err;
      }
      if (attempt < retries && isTransientAPNsError(err)) {
        const delay = Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}
```

- 3 attempts with exponential backoff: **2s → 4s → 8s**
- Only retries on transient errors (503, 500, timeout, connection errors)
- Permanent errors (410 Gone, 400 BadDeviceToken) are NOT retried

### 5.11 iOS-Side Token Acquisition

**Source: `LiveActivityManager.swift:68-97`**

```swift
pushTokenObservationTask = Task {
    for await tokenData in activity.pushTokenUpdates {
        let tokenHex = tokenData.map { String(format: "%02x", $0) }.joined()

        // Store in shared file for cross-process access
        if let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: appGroupID
        ) {
            let tokenFileURL = containerURL
                .appendingPathComponent("pushToken.txt")
            try? tokenHex.write(to: tokenFileURL, atomically: true,
                                encoding: .utf8)
        }

        // Also store in shared UserDefaults for backward compatibility
        UserDefaults(suiteName: appGroupID)?
            .set(tokenHex, forKey: "liveActivityPushToken")

        // Register with backend, passing content state so the backend
        // stores the correct state from the very first registration
        PushTokenService.shared.registerToken(
            tokenHex,
            activityId: activity.id,
            contentState: contentStateToDictionary(stateToRegister)
        )
    }
}
```

> **Important**: Do NOT call `UIApplication.registerForRemoteNotifications()`.
> Live Activity push tokens come from `Activity.pushTokenUpdates` with
> `pushType: .token`. Standard remote notification tokens are incompatible with
> Live Activity pushes.

The `Activity.request()` call must use `pushType: .token`:

```swift
let activity = try Activity.request(
    attributes: attributes,
    content: content,
    pushType: .token  // ← Required for push-to-update
)
```

---

## 6. Part 4: App Lifecycle Restoration

### The Problem

iOS can terminate the Live Activity for many reasons outside your control:

- User swipes it away from the Lock Screen
- iOS kills it during memory pressure
- Device reboots
- The `staleDate` is reached
- A critical push update fails

If the activity is gone and no code restarts it, the Dynamic Island is dead
until the user manually re-enables it. A production system must detect this
and silently restart.

### 6.1 Detection: The `liveActivityWasRunning` Flag

Two UserDefaults keys in the shared App Group suite track activity state:

| Key | Set To `true` | Set To `false` |
|-----|--------------|----------------|
| `liveActivityWasRunning` | `startActivity()` succeeds | `endActivity()` called (user intentionally stops) |
| `needsLiveActivityUpdate` | `QuickAddIntent` fires | `BackgroundRefreshHandler` processes it |

### 6.2 The Foreground Transition Handler

**Source: `CostGuardApp.swift:98-104`**

```swift
.onChange(of: scenePhase) { _, newPhase in
    if newPhase == .active {
        Task { @MainActor in
            AppLifecycleManager.shared.handleForegroundTransition()
        }
    }
}
```

**Source: `AppLifecycleManager.swift:31-82`**

```swift
func handleForegroundTransition() {
    // 1. Refresh premium status — catches SubscriptionStoreView
    //    purchases that bypass SKTransaction.updates listener
    Task { await StoreKitManager.shared.refreshPremiumStatus() }

    // 2. Re-schedule notifications from latest SwiftData
    Task {
        let context = ModelContext(sharedModelContainer)
        let s = try? context.fetch(FetchDescriptor<AppSettings>()).first
        let txs = (try? context.fetch(FetchDescriptor<Transaction>())) ?? []
        // ... recalculate budget, re-schedule notifications
    }

    // 3. Check Live Activity status
    let activities = Activity<CostGuardActivityAttributes>.activities
    let wasRunning = UserDefaults(suiteName: "group.com.cosa.CostGuard")?
        .bool(forKey: "liveActivityWasRunning") ?? false

    if activities.isEmpty {
        if wasRunning {
            // Activity was killed externally — restart it
            restartActivity()
        }
        // else: user intentionally ended it — do nothing
    } else {
        // Activity is alive — re-establish push token observation
        if let currentState = activities.first?.content.state {
            LiveActivityManager.shared
                .startPushTokenObservation(contentState: currentState)
        }
    }
}
```

### 6.3 The Full Restart Procedure

**Source: `AppLifecycleManager.swift:87-121`**

```swift
private func restartActivity() {
    let context = ModelContext(sharedModelContainer)
    let settings = try? context.fetch(FetchDescriptor<AppSettings>()).first
    let allTxs = (try? context.fetch(FetchDescriptor<Transaction>())) ?? []
    let recurringExps = (try? context.fetch(
        FetchDescriptor<RecurringExpense>())) ?? []

    // Materialize recurring expenses into transactions
    RecurringExpenseMaterializer.materialize(
        context: context, settings: settings
    )

    // Recalculate budget
    let monthlyIncome = settings?.monthlyIncome ?? 150000
    let daysInMonth = Calendar.current
        .range(of: .day, in: .month, for: Date())?.count ?? 30
    let dailyBudget = daysInMonth > 0
        ? monthlyIncome / Double(daysInMonth) : 0

    let budgetState = BudgetCalculator.calculate(
        transactions: allTxs,
        settings: settings,
        recurringExpenses: recurringExps
    )

    // Start fresh activity
    LiveActivityManager.shared.startActivity(
        monthlyIncome: monthlyIncome,
        dailyBudget: dailyBudget,
        budgetState: budgetState,
        settings: settings
    )

    // Push current state to backend heartbeat
    let contentState = LiveActivityManager.shared
        .makeContentState(budgetState: budgetState, settings: settings)
    LiveActivityManager.shared.syncStateToBackend(contentState: contentState)
}
```

### 6.4 Push Token Re-Establishment

When the activity survives but the app was backgrounded, the push token
observation (`Task` iterating `pushTokenUpdates`) may have been cancelled.
Re-establish it on every foreground transition. Passing the current
`ContentState` ensures the backend doesn't store a zero-state placeholder if the
token has rotated.

### 6.5 BackgroundRefreshHandler Chaining

**Source: `BackgroundRefreshHandler.swift:50`**

```swift
private static func handleTask(_ task: BGAppRefreshTask) {
    schedule()  // Chain the next refresh before doing work
    // ... fetch data, update activity, sync to backend
}
```

Each execution schedules the next ~15 minutes out, keeping the activity updated
even when the app stays backgrounded.

---

## 7. Part 5: State Synchronization

### The Problem

Three representations of user state exist simultaneously:

1. The Live Activity's `ContentState` — displayed in the Dynamic Island
2. The backend's `lastContentState` — pushed by the heartbeat
3. SwiftData / UserDefaults — the source of truth on disk

When the user purchases premium or changes their currency, **all three must be
updated together**. If the heartbeat pushes stale state (e.g. `isPremium: false`
after a purchase), the Dynamic Island **reverts** to showing free-tier content on
the next heartbeat cycle.

### 7.1 The Premium State Propagation Chain

**Source: `StoreKitManager.swift:45-51`**

```swift
private(set) var isPremium = false {
    didSet {
        if isPremium != oldValue {
            UserDefaults(suiteName: "group.com.cosa.CostGuard")?
                .set(isPremium, forKey: "isPremium")
        }
    }
}
```

The `didSet` observer writes to shared UserDefaults **immediately**, before any
other code runs. This ensures the widget extension can read the latest premium
state even if the main app hasn't saved SwiftData yet.

**Source: `CostGuardApp.swift:59-90`**

```swift
StoreKitManager.shared.onPremiumStateChanged = {
    [sharedModelContainer] isPremium in
    Task { @MainActor in
        let context = ModelContext(sharedModelContainer)
        let settings = try? context.fetch(
            FetchDescriptor<AppSettings>()).first

        // Force-update AppSettings immediately — ContentView's
        // .onChange(of:) may not have fired yet
        if let settings, settings.isPremium != isPremium {
            settings.isPremium = isPremium
            try? context.save()
        }

        // Recalculate budget and update Live Activity
        let budgetState = BudgetCalculator.calculate(/* ... */)
        LiveActivityManager.shared.updateActivity(
            with: budgetState, settings: settings
        )

        // Push NEW ContentState directly to backend, bypassing
        // activity.content.state (which may still be stale)
        let newState = LiveActivityManager.shared.makeContentState(
            budgetState: budgetState, settings: settings
        )
        LiveActivityManager.shared.syncStateToBackend(
            contentState: newState
        )
    }
}
```

### 7.2 The Race Condition Pattern

This is the single most important detail in the entire system:

**Source: `LiveActivityManager.swift:246-253`**

```swift
/// Pushes a specific ContentState to the backend bypassing the activity's
/// current state. Use this when the activity may not have updated yet
/// (e.g. immediately after purchase, before activity.update() propagates).
/// This prevents the race where activity.content.state is still stale.
func syncStateToBackend(
    contentState: CostGuardActivityAttributes.ContentState
) {
    pushToBackend(contentState: contentState)
}
```

Contrast with the "current state" variant:

**Source: `LiveActivityManager.swift:236-244`**

```swift
/// Reads activity.content.state directly — safe only when you know
/// the update has propagated.
func syncCurrentStateToBackend() {
    guard let activity = currentActivity else { return }
    let contentState = activity.content.state
    pushToBackend(contentState: contentState)
}
```

**Rule**: After calling `Activity.update()`, do NOT read `activity.content.state`
for the backend sync. `Activity.update()` is asynchronous — the `.content.state`
property may not reflect the new value yet. Always construct a **new**
`ContentState` and pass it to `syncStateToBackend(contentState:)`.

### 7.3 Settings Change Synchronization

When the user changes their currency code or spend-only mode in Settings, the
save handler follows the same pattern:

1. Save to SwiftData
2. Recalculate budget state
3. Build a new `ContentState` from the recalculated state
4. Call `updateActivity()` for the local UI
5. Call `syncStateToBackend(contentState:)` with the explicitly constructed state

### 7.4 The Serialization Contract

**Source: `LiveActivityManager.swift:271-285`**

```swift
private func contentStateToDictionary(
    _ cs: CostGuardActivityAttributes.ContentState
) -> [String: Any] {
    [
        "dailyBudgetRemaining": cs.dailyBudgetRemaining,
        "spentToday": cs.spentToday,
        "statusColor": cs.statusColor,
        "isGoalMode": cs.isGoalMode,
        "goalTitle": cs.goalTitle,
        "goalSaved": cs.goalSaved,
        "goalTarget": cs.goalTarget,
        "currencyCode": cs.currencyCode,
        "presetAmounts": cs.presetAmounts,
        "isPremium": cs.isPremium,
        "isSpendOnlyMode": cs.isSpendOnlyMode,
    ]
}
```

This dictionary is the **API contract** between iOS and the backend. Every field
in `ContentState` must be represented here. When you add a field to
`ContentState`, you must also:

1. Add it to `contentStateToDictionary()`
2. Add it to the backend's default placeholder:

**Source: `server.js:158-169`**

```js
lastContentState: contentState || {
    dailyBudgetRemaining: 0,
    spentToday: 0,
    statusColor: 'green',
    isPremium: false,
    // ... every field
}
```

### 7.5 Register Token with Initial State

**Source: `PushTokenService.swift:46-63`**

```swift
func registerToken(_ tokenHex: String, activityId: String,
                   isSandbox: Bool? = nil,
                   contentState: [String: Any]? = nil) {
    var body: [String: Any] = [
        "pushToken": tokenHex,
        "activityId": activityId,
        "isSandbox": isSandbox ?? Self.isSandboxBuild
    ]
    if let contentState = contentState {
        body["contentState"] = contentState  // ← prevents zero-state
    }
    // ...
}
```

Always pass `contentState` when registering. Without it, the backend stores
the default zero-state, and the first heartbeat after registration briefly
shows zeros in the Dynamic Island.

---

## 8. Part 6: Token Cleanup & Error Handling

### The Problem

APNs push tokens become invalid when:
- The user deletes the app
- The Live Activity ends
- The device is reset
- The token rotates (rare but possible)

Sending pushes to dead tokens wastes APNs quota, generates unnecessary errors,
and costs money at scale.

### 8.1 Client-Side Unregistration (The Happy Path)

**Source: `LiveActivityManager.swift:307-334`**

```swift
func endActivity() {
    guard let activity = currentActivity else { return }

    // Capture token BEFORE ending the activity
    let pushToken = readPushToken()

    Task {
        await activity.end(dismissalPolicy: .immediate)

        // Clear restoration flag
        UserDefaults(suiteName: "group.com.cosa.CostGuard")?
            .set(false, forKey: "liveActivityWasRunning")

        // Tell backend to stop heartbeats IMMEDIATELY.
        // Without this, the backend only discovers the dead token
        // via 410 Gone on the next heartbeat (up to 1 hour later).
        if let token = pushToken {
            PushTokenService.shared.unregisterToken(token)
        }
    }
}
```

**Source: `PushTokenService.swift:127-153`**

```swift
func unregisterToken(_ pushToken: String) {
    // POST /unregister-token with { pushToken }
    // Backend calls tokenStore.delete(pushToken)
}
```

Without explicit unregistration, the backend keeps heartbeating the dead token
until it receives a `410 Gone` from APNs — up to 1 hour of wasted pushes.

### 8.2 Server-Side Cleanup via APNs Error Codes

**Source: `server.js:542-563`**

```js
req.on('end', () => {
  if (status === 200) {
    finish(null);
  } else {
    // ── Token cleanup on permanent APNs errors ──
    if (status === 410) {
      // 410 Gone: Apple will never accept pushes for this token
      logAPNs(`Token ... returned 410 Gone — deleting from store`);
      tokenStore.delete(pushToken);
    } else if (status === 400) {
      const body = tryParseJSON(responseBody);
      if (body && body.reason === 'BadDeviceToken') {
        // 400 BadDeviceToken: token is permanently invalid
        logAPNs(`Token ... is BadDeviceToken — deleting from store`);
        tokenStore.delete(pushToken);
      }
    }
    finish(err);
  }
});
```

### 8.3 FCM Token Cleanup

**Source: `server.js:692-701`**

```js
// UNREGISTERED: token was deleted on the device side
// NOT_FOUND: token is invalid or expired
// INVALID_ARGUMENT: token is malformed
const msg = err.message || '';
if (msg.includes('UNREGISTERED') ||
    msg.includes('NOT_FOUND') ||
    msg.includes('INVALID_ARGUMENT')) {
  tokenStore.delete(fcmToken);
}
```

### 8.4 Error Resilience Summary

| Layer | Mechanism |
|-------|-----------|
| **Backend retry** | 3 attempts, exponential backoff 2s/4s/8s |
| **Backend permanent errors** | 410, 400 BadDeviceToken → delete token, no retry |
| **Backend transient errors** | 503, 500, timeout → retry with backoff |
| **Backend timeout** | 10s per push, destroys HTTP/2 session on timeout |
| **Backend connection recovery** | Auto-reconnect on error/close |
| **iOS fire-and-forget** | `URLSession.dataTask` — no client-side retry; next BGTask/foreground covers it |

### 8.5 Current Gaps (Production Hardening)

1. **No periodic garbage collection sweep** — Tokens that went dead while the
   server was down are never cleaned up unless a heartbeat fires.
2. **No staleDate-based pruning** — Tokens with no `lastSeen` update in N days
   are never removed.
3. **No activity ID validation** — If the same device starts a new activity with
   a new token, the old token lingers until a 410 fires.
4. **In-memory token store** — Server restart = empty store, all clients must
   re-register. For production, replace with Redis and TTL indexes.

### 8.6 Production Hardening

Recommended improvements for scale:

```js
// 1. Replace in-memory Map with Redis
const redis = require('redis');
// Store tokens with TTL: EXPIRE token 604800 (7 days)
// On heartbeat: check TTL; if expired, skip. If 410, DEL immediately.

// 2. Add periodic GC sweep (runs every 6 hours)
async function garbageCollectTokens() {
  const tokens = await redis.keys('token:*');
  for (const key of tokens) {
    const entry = JSON.parse(await redis.get(key));
    const age = Date.now() - entry.lastSeen;
    if (age > 7 * 24 * 3600 * 1000) { // 7 days
      await redis.del(key);
    }
  }
}

// 3. Deduplicate by activityId
// On /register-token: if an existing token has the same activityId,
// delete the old one (the activity was restarted with a new token).
```

---

## 9. Common Pitfalls

### P1: Defining ActivityAttributes in Both Targets
Duplicated type → push decoding fails silently. **Fix**: Embedded framework.
→ [Part 1](#3-part-1-cross-process-type-identity)

### P2: Forgetting `apns-priority: 5`
Default APNs priority is 10 (immediate). Live Activities **require** priority 5.
Without it, APNs rejects the push. → [Part 3.7](#57-apns-push-request-anatomy)

### P3: Using the Wrong APNs Topic
The topic must be `{bundleID}.push-type.liveactivity`, not just `{bundleID}`.
Topics are typed — a standard app topic will not route to the widget extension.
→ [Part 3.7](#57-apns-push-request-anatomy)

### P4: Including `alert`/`sound`/`badge` in the Push Payload
These keys cause the push to be treated as a user-visible notification rather
than a silent Live Activity update. The payload should contain ONLY `timestamp`,
`event`, and `content-state`. → [Part 3.7](#57-apns-push-request-anatomy)

### P5: `staleDate <= Heartbeat Interval`
Always give yourself at least 2× margin. One missed push kills the activity.
Formula: `staleDate = 2 × heartbeatInterval`. → [Part 3.2](#52-heartbeat-interval-math)

### P6: Calling `registerForRemoteNotifications()` for Live Activity Tokens
Live Activity push tokens are a **separate system** from standard remote
notification tokens. They come from `Activity.pushTokenUpdates` and are
incompatible with standard notification tokens. → [Part 3.11](#511-ios-side-token-acquisition)

### P7: Syncing `activity.content.state` After Calling `update()`
`Activity.update()` is asynchronous. The `.content.state` property does not
update immediately. Always construct a **new** `ContentState` and pass it
directly to the backend. → [Part 5.2](#72-the-race-condition-pattern)

### P8: Not Passing Initial `contentState` on Token Registration
The backend stores a zero-state placeholder. The first heartbeat after
registration briefly shows zeros in the Dynamic Island.
→ [Part 5.5](#75-register-token-with-initial-state)

### P9: Not Calling `unregisterToken()` on `endActivity()`
The backend keeps heartbeating dead tokens until a 410 arrives — up to 1 hour
of wasted pushes. → [Part 6.1](#81-client-side-unregistration-the-happy-path)

### P10: In-Memory Token Store Without Persistence
Server restart = all clients must re-register. At scale, use Redis with TTL
indexes. → [Part 5.4](#54-token-store-design), [Part 6.6](#86-production-hardening)

### P11: Not Handling 410 Gone on the Backend
Dead tokens accumulate indefinitely, consuming APNs quota and generating errors.
→ [Part 6.2](#82-server-side-cleanup-via-apns-error-codes)

### P12: Widget Extension Directly Calling `Activity.update()`
Only the creating process can update. The call compiles but silently fails.
Use `BGAppRefreshTask` instead. → [Part 2](#4-part-2-data-write-decoupling)

### P13: Missing `NSSupportsLiveActivitiesFrequentUpdates`
Without this Info.plist key, iOS may throttle or reject frequent push updates.
Required for heartbeat systems. Add to main app's Info.plist:
```xml
<key>NSSupportsLiveActivitiesFrequentUpdates</key>
<true/>
```

### P14: Generating a New JWT Provider Token for Every Push
Apple enforces `TooManyProviderTokenUpdates`. Cache the JWT for 30 minutes.
→ [Part 3.8](#58-jwt-provider-token-apns-authentication)

---

## 10. Complete Implementation Checklist

### Framework & Project Setup
- [ ] 1. Create Embedded Framework Target in Xcode → [Part 1]
- [ ] 2. Move `ActivityAttributes` to framework (target membership: framework only) → [Part 1]
- [ ] 3. Link framework in main app target (Embed & Sign, `CodeSignOnCopy`) → [Part 1]
- [ ] 4. Link framework in widget extension (`@executable_path/../../Frameworks`) → [Part 1]
- [ ] 5. Verify cross-process type identity (print type reflection from both targets) → [Part 1]
- [ ] 6. Configure App Group in entitlements (both targets, same group ID) → [Part 1]
- [ ] 7. Add `NSSupportsLiveActivities` and `NSSupportsLiveActivitiesFrequentUpdates` to main app Info.plist → [Part 3]
- [ ] 8. Add `BGTaskSchedulerPermittedIdentifiers` and `UIBackgroundModes` (`fetch`) to Info.plist → [Part 2]
- [ ] 9. Set up shared SwiftData container using App Group SQLite file → [Part 2]

### iOS: Live Activity Manager
- [ ] 10. Implement `logAuthorizationStatus()` for diagnostics
- [ ] 11. Implement `startActivity()` with `pushType: .token` and `staleDate` → [Part 3]
- [ ] 12. Implement `updateActivity()` with fresh `staleDate` on every update → [Part 3]
- [ ] 13. Implement `startPushTokenObservation()` — store token in shared file + UserDefaults → [Part 3.11]
- [ ] 14. Implement `makeContentState()` factory method → [Part 5]
- [ ] 15. Implement `contentStateToDictionary()` — all ContentState fields → [Part 5.4]
- [ ] 16. Implement `syncStateToBackend(contentState:)` — bypass race condition → [Part 5.2]
- [ ] 17. Implement `endActivity()` — capture token, unregister, clear flag → [Part 6.1]
- [ ] 18. Manage `liveActivityWasRunning` flag in shared UserDefaults → [Part 4.1]

### iOS: Supporting Services
- [ ] 19. Implement `PushTokenService` — `registerToken(contentState:)`, `triggerUpdate()`, `unregisterToken()` → [Part 3, 6]
- [ ] 20. Implement `AppLifecycleManager` — foreground handler, restoration detection, `restartActivity()` → [Part 4]
- [ ] 21. Implement `BackgroundRefreshHandler` — register, schedule (chain), handle with `needsLiveActivityUpdate` flag → [Part 2]
- [ ] 22. Wire `CostGuardApp.init()` — BGTask registration, `scenePhase` observer, `onPremiumStateChanged`, comment about NOT calling `registerForRemoteNotifications()` → [Part 4]
- [ ] 23. Implement `QuickAddIntent` (or AppIntent equivalents) — SwiftData write, BGTask submit, fallback flag, best-effort APNs push → [Part 2]
- [ ] 24. Wire `StoreKitManager` — `isPremium didSet` → shared UserDefaults, `onPremiumStateChanged` → update activity + sync to backend → [Part 5.1]

### Backend
- [ ] 25. Set up Node.js Express server with 4 endpoints (`/register-token`, `/update-activity`, `/unregister-token`, `/health`) → [Part 3.3]
- [ ] 26. Implement token store (Map for dev, Redis with TTL for production) → [Part 3.4]
- [ ] 27. Implement heartbeat loop — `sendHeartbeats()` every 30 minutes → [Part 3.5]
- [ ] 28. Implement APNs HTTP/2 connection pool (sandbox + production, serial queues) → [Part 3.6]
- [ ] 29. Implement JWT provider token generation with 30-minute cache → [Part 3.8]
- [ ] 30. Implement APNs push with retry (3 attempts, exponential backoff) and error-code-based token cleanup → [Part 3.10, 6.2]
- [ ] 31. Implement FCM push with UNREGISTERED/NOT_FOUND cleanup (if Android needed) → [Part 6.3]

### Testing
- [ ] 32. Test: Start activity, verify push token registered in backend → [Part 3]
- [ ] 33. Test: Background app, verify heartbeat keeps activity alive for 2+ hours → [Part 3]
- [ ] 34. Test: Kill app from app switcher, foreground it — verify activity restarts → [Part 4]
- [ ] 35. Test: Widget Quick-Add updates activity via BGTask within ~30 seconds → [Part 2]
- [ ] 36. Test: Premium purchase updates Dynamic Island instantly (no stale `isPremium: false`) → [Part 5]
- [ ] 37. Test: End activity from settings, verify backend token unregistered → [Part 6]
- [ ] 38. Test: Force 410 by deleting app, verify token deleted from store on next heartbeat → [Part 6]
- [ ] 39. Test: Change currency code, verify heartbeat pushes correct banknote presets → [Part 5.3]

### Production Hardening
- [ ] 40. Replace in-memory token store with Redis + TTL indexes → [Part 6.6]
- [ ] 41. Add periodic GC sweep for tokens with no `lastSeen` in 7+ days → [Part 6.6]
- [ ] 42. Add activity ID deduplication on `/register-token` → [Part 6.6]
- [ ] 43. Add monitoring/alerting for heartbeat failure rate → [Part 6]

---

## 11. Appendices

### A. Full File Listing

| File | Lines | Purpose |
|------|-------|---------|
| `CostGuardShared/CostGuardActivityAttributes.swift` | 70 | Shared `ActivityAttributes` type in embedded framework |
| `CostGuard/LiveActivityManager.swift` | 367 | Live Activity lifecycle, push tokens, state sync |
| `CostGuard/AppLifecycleManager.swift` | 148 | Foreground restoration, activity restart |
| `CostGuard/CostGuardApp.swift` | 107 | App init, `scenePhase` wiring, premium callback |
| `CostGuard/BackgroundRefreshHandler.swift` | 133 | `BGAppRefreshTask` handler with chaining |
| `CostGuard/PushTokenService.swift` | 155 | Backend HTTP client (`register`/`trigger`/`unregister`) |
| `CostGuard/StoreKitManager.swift` | 361 | Premium state with `didSet` → UserDefaults propagation |
| `CostGuardWidgetExtension/QuickAddIntent.swift` | 204 | 4-layer cross-process update fallback |
| `CostGuardWidgetExtension/CostGuardWidgetExtensionLiveActivity.swift` | 469 | Widget UI: Dynamic Island, Lock Screen, Compact |
| `CostGuardWidgetExtension/SharedModels.swift` | 115 | Duplicated SwiftData models for widget extension |
| `backend/server.js` | 709 | Heartbeat server, APNs HTTP/2, FCM, token store |

### B. APNs Payload Template

```json
{
  "aps": {
    "timestamp": 1752086400,
    "event": "update",
    "content-state": {
      "dailyBudgetRemaining": 50.0,
      "spentToday": 12.34,
      "statusColor": "green",
      "isGoalMode": false,
      "goalTitle": "",
      "goalSaved": 0,
      "goalTarget": 0,
      "currencyCode": "USD",
      "presetAmounts": [5, 10, 20, 50],
      "isPremium": false,
      "isSpendOnlyMode": false
    }
  }
}
```

**Required HTTP/2 headers:**

```
:method = POST
:path = /3/device/{pushTokenHex}
authorization = bearer {jwtProviderToken}
apns-push-type = liveactivity
apns-topic = {bundleID}.push-type.liveactivity
apns-priority = 5
```

### C. Backend Environment Variables

```bash
# Server
PORT=3000
PUSH_API_SECRET=your-secret-here

# APNs (Apple Push Notification service)
APNS_KEY_ID=ABC1234567          # 10-char Key ID from Apple Developer
APNS_TEAM_ID=DEF1234567         # 10-char Team ID
APNS_KEY_PATH=./AuthKey.p8      # Path to .p8 private key file
APNS_TOPIC_PREFIX=com.yourapp   # Bundle ID (without .push-type.liveactivity)
APNS_USE_SANDBOX=true           # false for production

# FCM / Firebase (optional — for Android)
# Option A: Path to service account JSON
GOOGLE_APPLICATION_CREDENTIALS=./service-account.json

# Option B: Individual env vars
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

### D. Xcode Build Settings Reference

**Main App Target:**
```
LD_RUNPATH_SEARCH_PATHS = @executable_path/Frameworks
Embed Frameworks phase: CodeSignOnCopy, RemoveHeadersOnCopy
```

**Widget Extension Target:**
```
FRAMEWORK_SEARCH_PATHS = $(inherited) $(BUILT_PRODUCTS_DIR)
LD_RUNPATH_SEARCH_PATHS = $(inherited) @executable_path/Frameworks @executable_path/../../Frameworks
```

**Framework Target:**
```
DYLIB_INSTALL_NAME_BASE = @rpath
SKIP_INSTALL = YES
DEFINES_MODULE = YES
```

**Both App + Extension Entitlements:**
```xml
<key>com.apple.security.application-groups</key>
<array>
    <string>group.com.yourapp</string>
</array>
```

**Main App Entitlements (additionally):**
```xml
<key>aps-environment</key>
<string>development</string>  <!-- production for release -->
```

---

> **Built and battle-tested in Flowy Budget.**
> Questions? Issues? Open a discussion in the repository.
