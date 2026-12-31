# static-checks Specification

## Purpose
TBD - created by syncing change static-check-pipeline. Update Purpose after archive.
## Requirements
### Requirement: The checker is a pure, execution-free library

The static-check pipeline SHALL be a pure TypeScript library: candidate mini-app source
(a string) in, a structured `CheckReport` out. It SHALL perform no I/O, hold no global
state, and produce identical reports for identical inputs. It MUST NOT execute, import,
`eval`, or otherwise run any part of the checked source — analysis is AST-only. A green
report is necessary but never sufficient: containment authority remains the sandbox runtime,
and run-behavior authority remains the synthetic run.

#### Scenario: Same source, same report

- **WHEN** the same source string is checked twice (any process, any order)
- **THEN** the two reports are deeply equal

#### Scenario: Hostile source is never executed

- **WHEN** a checked source contains top-level statements with observable side effects
  (e.g., writes to a module-scope sentinel, an unconditional `throw`)
- **THEN** checking completes and no such statement's effect is observable in the checking
  process

### Requirement: Parse gate runs first and alone

The pipeline SHALL parse the source with the TypeScript compiler and emit syntax errors as
catalog diagnostics. On an unparseable source, no other pass SHALL run (their results would
be noise against a broken tree), and the report still carries the parse diagnostics with
line positions in the original source.

#### Scenario: Syntax error short-circuits

- **WHEN** a source with a syntax error is checked
- **THEN** the report contains a parse-kind error diagnostic with the offending line, and no
  diagnostics from any later pass

### Requirement: Imports resolve only to vc-sdk

Every module specifier in a candidate SHALL be exactly `vc-sdk` (the #37 emit contract), wherever the specifier appears: an import declaration, a re-export (`export … from '<specifier>'`, `export * from '<specifier>'`), or an import-equals declaration (`import x = require('<specifier>')`).

Any other specifier in any of those positions, any `require(...)` call, and any dynamic `import(...)` SHALL each produce an error diagnostic whose hint names the allowed import.

#### Scenario: Off-allowlist import

- **WHEN** the source contains `import x from 'lodash'` (or `react`, `react/jsx-runtime`,
  a relative path, or a subpath like `vc-sdk/ui`)
- **THEN** the report contains an error diagnostic identifying the specifier and a hint
  pointing at `vc-sdk`

#### Scenario: Dynamic import

- **WHEN** the source contains `await import('vc-sdk')`
- **THEN** the report contains an error diagnostic (dynamic import is rejected regardless of
  specifier)

#### Scenario: A re-export of a file path is rejected

- **WHEN** the source contains `export * from '/etc/hosts'` or `export { x } from '../../server/src/main'`
- **THEN** the report contains an error diagnostic identifying the specifier, and the candidate never reaches the build stage

#### Scenario: An import-equals require is rejected

- **WHEN** the source contains `import cfg = require('./config.json')`
- **THEN** the report contains an error diagnostic identifying the specifier

### Requirement: Forbidden-global walk closes T8

The pipeline SHALL detect references to forbidden capability globals by **binding
resolution, not token matching** (decisions #37, T8). The walk SHALL flag, with an error
diagnostic each: direct references to forbidden globals (the neutralize-list names, `eval`,
`Function`, `document`, the frame-navigation and native-bridge names `location`/
`ReactNativeWebView`/`webkit`, and the global roots `window`/`globalThis`/`self`/`top`/
`parent`/`frames`); member or computed access to forbidden names through a global root **or through
any local alias of one** (taint follows lexical assignment); computed member access on a
global-root alias even when the key is statically unknown; `.constructor` member access
(the prototype-walk codegen step); `__proto__` access and any `Object.defineProperty`/
`Object.setPrototypeOf`/`Object.assign` whose target resolves to a shared prototype; and
string-argument `setTimeout`/`setInterval` (implicit eval).

#### Scenario: Token scan would miss alias indirection

- **WHEN** the source contains `const g = globalThis; const k = 'fe' + 'tch'; g[k](url)`
- **THEN** the report contains an error diagnostic at the computed access on `g`, even
  though no `fetch` token appears in the source

#### Scenario: Prototype-walk codegen

- **WHEN** the source contains `({}).constructor.constructor('return 1')()`
- **THEN** the report contains an error diagnostic at the `.constructor` access

#### Scenario: Object.prototype pollution attempt

- **WHEN** the source assigns through `__proto__` or calls `Object.defineProperty` with a
  shared prototype as target
- **THEN** the report contains an error diagnostic naming the pollution pattern

#### Scenario: Honest shadowing is not flagged

- **WHEN** the source declares and uses its own local binding named like a forbidden global
  (e.g., a parameter named `fetch` used only as a plain value within its scope)
- **THEN** the report contains no forbidden-global diagnostic for those uses

### Requirement: The app manifest is extracted statically, literal-only

The pipeline SHALL extract `{name, initial, screens, capabilities, schema}` from the
source's single default-exported `defineApp({...})` call by reading AST literals only.
A source with no default-exported `defineApp({...})` call has no manifest to extract and
SHALL produce no manifest diagnostic in the pure checker library. A duplicated
`defineApp` default export, a present-but-malformed `defineApp`, or a manifest field whose
value is not statically analyzable (spread, call result, imported identifier indirection)
SHALL produce an error diagnostic. The extracted manifest SHALL be included in the report
whenever extraction succeeds — including on otherwise-failing reports — as the
harness-side source of the app record. A `name` that is a literal but blank SHALL draw a
warning diagnostic naming the field, and the manifest SHALL still be extracted.

#### Scenario: A blank name draws a warning

- **WHEN** the source declares `name: '  '`
- **THEN** the report carries a blank-name warning with a hint asking for a short name, no error, and
  the extracted manifest

#### Scenario: Computed capabilities rejected

- **WHEN** the source declares `capabilities: someArray` or `capabilities: ['sto' + 'rage']`
- **THEN** the report contains a manifest-not-static error diagnostic with a hint requiring
  a literal array of capability strings

#### Scenario: Extraction survives other failures

- **WHEN** a source has a valid literal `defineApp` argument but a forbidden-global
  violation elsewhere
- **THEN** the report is failing AND still carries the extracted manifest

### Requirement: Capability declarations match capability use, both directions

Using a capability-backed SDK export without declaring its capability SHALL produce an
error diagnostic with the same kind vocabulary as the runtime gate's denial
(`undeclared_capability`). Declaring a capability no SDK use requires SHALL produce a
warning diagnostic (`unused_capability` — the §5.4 consent sheet must not list ghosts).
The export→capability mapping SHALL be a data table such that a new capability is one row.

#### Scenario: Used but undeclared

- **WHEN** the source imports and calls `storage.kv.set` with `capabilities: []`
- **THEN** the report contains an `undeclared_capability` error naming `storage`, with a
  hint showing the corrected `capabilities` array

#### Scenario: Declared but unused

- **WHEN** the source declares `capabilities: ['storage']` and never uses a storage export
- **THEN** the report contains an `unused_capability` warning naming `storage`

### Requirement: Screen graph resolves statically

The pipeline SHALL verify that `initial` names a key of `screens`. Navigation-target
resolution SHALL be table-driven data: for every recognized navigation call shape, a
string-literal target must name a declared screen, and a target that is not a string
literal SHALL produce an error diagnostic (the same conservative policy as computed global
access: the static answer to an undecidable target is "don't write that"). The shipped
shapes table SHALL contain the row `{object: 'nav', method: 'navigate', argIndex: 0}`
(the `sdk-navigation` surface); `nav.back()` takes no target argument and has no row.
The row's `object` names a `vc-sdk` export, not a textual source identifier: the checker
SHALL recognize direct imports, renamed imports, and namespace-qualified access, and SHALL
ignore unrelated local or shadowed bindings with the same spelling. Future navigation shapes
continue to land as data updates, not checker changes.

#### Scenario: Dangling nav target

- **WHEN** a mini-app source contains `nav.navigate('Settings')` and `'Settings'` names no
  `screens` key
- **THEN** the report contains an error diagnostic naming the unresolved target and listing
  the declared screens in its hint

#### Scenario: Non-literal nav target

- **WHEN** a mini-app source contains `nav.navigate(screenVar)` where the target argument is
  not a string literal
- **THEN** the report contains an error diagnostic applying the conservative policy (the
  static answer to an undecidable target is "don't write that")

#### Scenario: Aliased and namespace nav imports

- **WHEN** a mini-app calls either an aliased `vc-sdk` nav import or `sdk.nav.navigate(...)`
  through a `vc-sdk` namespace import
- **THEN** literal and non-literal target validation is identical to direct `nav.navigate(...)`

#### Scenario: Honest local nav shadow

- **WHEN** a local or parameter binding named `nav` is unrelated to the `vc-sdk` export
- **THEN** its method calls do not produce navigation-target diagnostics

#### Scenario: Unresolvable initial

- **WHEN** `initial: 'Hom'` does not match any `screens` key
- **THEN** the report contains an error diagnostic with a hint listing the declared screens

### Requirement: SDK lint steers toward the taught path

The pipeline SHALL implement the steering rules the runtime deliberately leaves unenforced:
raw `setTimeout`/`setInterval`/`requestAnimationFrame` use SHALL produce a warning
diagnostic whose hint names the SDK answer (`delay`/`interval` — the effects-and-cues
contract note: raw timers stay unstripped, steering lives here). Lint rules SHALL be
defined globally in the catalog (no per-app suppression, §8.2).

#### Scenario: Raw timer steered

- **WHEN** the source calls `setTimeout(cb, 1000)` with a function argument
- **THEN** the report contains a warning diagnostic with a hint naming `delay`/`interval`
  from `vc-sdk`

### Requirement: The schema check reuses the storage engine's pure functions

The pipeline SHALL validate an extracted `schema` literal with the storage engine's
exported `validateArtifact` (surfacing its kinds verbatim: `invalid_artifact`,
`malformed_id`, `id_reuse`, `bad_field_type`, `bad_default`), and — when the caller
supplies the app's applied schema (the edit flow; the server is stateless, the device
ships it) — SHALL run the exported `diffSchemas` and surface its conflict classes
(`type_change`, `tombstone_violation`, `missing_default`) as error diagnostics preserving
the engine's kind names and hints. With no applied schema supplied, the diff baseline
SHALL be the empty applied schema.

When an applied schema IS supplied, the pass SHALL additionally enforce the **monotone
allocation floor** (decision #52 D5): within each collection present in the applied schema,
every field ID the candidate introduces SHALL have an ordinal strictly greater than the
maximum ordinal among that collection's active **and** retired columns. A field ID at or
below that floor SHALL produce an `id_below_floor` error diagnostic whose hint names the
next free ID, even when `diffSchemas` alone would have classified the artifact as additive
(reusing a never-allocated gap below the maximum is invisible to a diff but violates the
allocation contract). Collections absent from the applied schema have no floor there.

A collection that only the supplied declared fields name (a saved version declares it, the store never
created it) SHALL count as burned: a candidate MAY reuse its id only when it declares every one of that
collection's declared fields and gives every field in the collection a default, so that this version and
the saved one can both open, whichever opens first. A field that the schema of the version being changed
declares in that collection without a default SHALL need none, since every version before it has the field
too; a field it declares with a default, or does not declare, still needs one, as does every field when that
schema is absent or not a valid artifact. A missing declared field SHALL be an `id_reuse` error
diagnostic on the collection whose hint names the missing fields and the next free collection id, and a
field without a default it needs SHALL be a `missing_default` error diagnostic.

#### Scenario: Generation-time conflict caught before any run

- **WHEN** a checked source's schema redeclares an applied field's burned ID with a
  different type, and the applied schema is supplied
- **THEN** the report contains a `type_change` error diagnostic whose hint matches the
  engine's fix hint for the same conflict

#### Scenario: First generation validates shape only

- **WHEN** a source with a well-formed schema literal is checked without an applied schema
- **THEN** the report contains no schema diagnostics

#### Scenario: Allocation below the floor is caught

- **WHEN** the supplied applied schema's collection has burned IDs `f1` and `f5` (so `f2`–`f4`
  were never allocated) and the checked source introduces a new field `f3`
- **THEN** the report contains an `id_below_floor` error diagnostic naming `f3` and hinting
  at `f6`

#### Scenario: Allocation above the floor is clean

- **WHEN** the same applied schema is supplied and the checked source introduces `f6`
- **THEN** the report contains no `id_below_floor` diagnostic

#### Scenario: A retired column still raises the floor

- **WHEN** the applied schema's collection has active `f2` and retired `f9`, and the checked
  source introduces `f5`
- **THEN** the report contains an `id_below_floor` diagnostic — a tombstoned ID is burned and
  the floor counts it

#### Scenario: A never-opened version's collection id is not reused for another collection

- **WHEN** the declared fields name collection `c2` with `f1` and `f2`, the applied schema has no `c2`, and
  the candidate declares `c2` without `f2`
- **THEN** the report contains an `id_reuse` error diagnostic for `c2` naming `f2` and hinting at `c3`

#### Scenario: The same never-opened collection may be kept

- **WHEN** the candidate declares `c2` with `f1` and `f2`, each with its declared type and a default
- **THEN** the report contains no schema diagnostic for `c2`

#### Scenario: A never-opened app's own schema is accepted unchanged

- **WHEN** the declared fields name `c1` with `f1`, the applied schema is empty, the version being changed
  declares `c1.f1` without a default, and the candidate declares the same
- **THEN** the report contains no schema diagnostic

#### Scenario: A default the version being changed has is not dropped

- **WHEN** the version being changed declares `c1.f2` with a default, the store has no `c1`, and the candidate
  declares `c1.f2` without one, or adds `f3` without one
- **THEN** the report contains a `missing_default` error diagnostic for that field

### Requirement: The kind vocabulary grows additively for the generation loop

The closed diagnostic-kind vocabulary in the checks contract module SHALL gain exactly the kinds the
generation loop needs and no others, added to the existing array-first list so the type and the runtime
self-check cannot drift, and no consumer SHALL mint a kind string outside that module.

Those kinds are: `id_below_floor` (a new field ID at or below the applied schema's burned-ID floor),
`build_failure` (the candidate parsed but the production bundle contract could not build it),
`schema_identity_drift` (an edit candidate abandons a collection or active field id the applied schema
contains), `storage_surface_drift` (an edit candidate stops reading a storage location the previous
source read), and `storage_surface_dynamic` (a storage-facade argument that is not a string literal, so
continuity cannot be verified — the only warning-severity member of this set).

The module SHALL additionally carry the storage engine's **verb-time** error kinds verbatim —
`type_mismatch`, `unknown_collection`, `unknown_field`, `unknown_record`, `unqueryable_field` and
`kv_too_large` — so a runtime denial the synthetic run observes has a name in the closed vocabulary
rather than being dropped. The host-fault kinds `not_open` and `corrupt_storage` SHALL NOT be added:
they describe the harness's own engine state, not a candidate mistake.

#### Scenario: New kinds are in the central list

- **WHEN** the checks contract module's kind list is inspected
- **THEN** `id_below_floor`, `build_failure`, `schema_identity_drift`, `storage_surface_drift`,
  `storage_surface_dynamic` and the six verb-time storage kinds appear in it, and the derived kind type
  includes them

#### Scenario: Host-fault kinds stay out

- **WHEN** the checks contract module's kind list is inspected for `not_open` and `corrupt_storage`
- **THEN** neither appears in it

#### Scenario: No ad-hoc kinds elsewhere

- **WHEN** the generation pipeline's sources are inspected for diagnostic construction
- **THEN** every `kind` value used is a member of the central vocabulary

### Requirement: An edit candidate keeps the applied schema's collections and fields

When an applied schema is supplied, the checker SHALL report a `schema_identity_drift` error diagnostic for every collection id present in the applied schema that the candidate's schema artifact does not declare, and for every **active** field id within a declared collection that the candidate neither declares nor lists in that collection's own `tombstones`.

Field ids already retired in the applied schema SHALL be exempt. Collections the candidate introduces that the applied schema does not contain SHALL be unconstrained. Each diagnostic's hint SHALL name the abandoned id and state that the user's existing rows live under it, so repair can restore the id rather than invent a new one. This is a generation-time rule only: the engine's tolerance for an older artifact that omits newer fields is unchanged, because a restore never passes through the checker.

#### Scenario: An abandoned collection id is caught

- **WHEN** the applied schema contains collection id `c1` and the checked candidate's schema declares only a new collection with id `c2`
- **THEN** the report contains a `schema_identity_drift` error diagnostic naming `c1`, whose hint says the existing rows live under it

#### Scenario: An abandoned field id is caught

- **WHEN** the applied schema's collection `c1` has active field ids `f1` and `f2`, and the candidate declares `c1` with `f2` only and no tombstone for `f1`
- **THEN** the report contains a `schema_identity_drift` error diagnostic naming `f1`

#### Scenario: A deliberate tombstone is not drift

- **WHEN** the same candidate declares `c1` with `f2` and lists `f1` in that collection's `tombstones`
- **THEN** the report contains no `schema_identity_drift` diagnostic

#### Scenario: A first generation is unconstrained

- **WHEN** a candidate is checked with no applied schema supplied
- **THEN** the report contains no `schema_identity_drift` diagnostic

### Requirement: An edit candidate keeps reading where the data already is

When the caller supplies the previous source's storage surface, the checker SHALL report a `storage_surface_drift` error diagnostic for every kv key literal and every record-collection literal in that surface which the candidate's own surface does not contain.

The rule SHALL be superset, never equality: a candidate may add storage locations and may never stop reading one. A storage-facade argument that is not a string literal SHALL produce a `storage_surface_dynamic` **warning** diagnostic at that call site — never silence — and SHALL suppress `storage_surface_drift` for that facade (`kv` or `records`) in that candidate, since a computed key makes the absence unprovable in both directions. Each drift hint SHALL name the missing location and state that the user's existing data lives there. With no previous surface supplied, neither diagnostic SHALL be emitted.

#### Scenario: A dropped kv key is caught

- **WHEN** the previous surface names kv key `habitCompletionHistory` and the checked candidate reads no kv key at all
- **THEN** the report contains a `storage_surface_drift` error diagnostic naming `habitCompletionHistory`, whose hint says the user's existing data lives there

#### Scenario: A dropped collection is caught

- **WHEN** the previous surface names collection `Completions` and the candidate's `storage.records.*` calls name only `Streaks`
- **THEN** the report contains a `storage_surface_drift` error diagnostic naming `Completions`

#### Scenario: Adding a location is not drift

- **WHEN** the candidate reads the previous surface's kv key and collection and additionally appends to a new collection
- **THEN** the report contains no `storage_surface_drift` diagnostic

#### Scenario: A computed key warns and suppresses the error

- **WHEN** the previous surface names kv key `total` and the candidate calls `storage.kv.get(someVariable)`
- **THEN** the report contains a `storage_surface_dynamic` warning at that call site and no `storage_surface_drift` diagnostic for the kv facade

#### Scenario: A new app is unconstrained

- **WHEN** a candidate is checked with no previous surface supplied
- **THEN** the report contains neither `storage_surface_drift` nor `storage_surface_dynamic` for absence

### Requirement: Honest code produces zero diagnostics

The check suite SHALL maintain a population of honest, corpus-shaped fixture sources
(including the repo's real `fixtures/*.app.tsx`, except `latency-probe.app.tsx` — it
bypasses the SDK via raw `globalThis.__whimSyscall` to reach the facade-less `diag`
capability, SHALL NOT be in the honest set, and SHALL instead be pinned as an
expected-flagged sample) that produce **zero** diagnostics, and a
hostile population (authored in a separate session per §16.4) that each produce their
expected diagnostic. Both populations gate CI: the honest set is the false-positive
regression gate (§8.2 — a check that fires on working code is a bug in the check), and the
hostile set is the proof the walk isn't vacuously green.

#### Scenario: Real fixtures stay clean

- **WHEN** `checks:test` runs the honest fixture population
- **THEN** every honest fixture's report is `ok` with zero diagnostics of any severity

#### Scenario: Bypass corpus stays caught

- **WHEN** `checks:test` runs the hostile fixture population
- **THEN** every hostile fixture's report contains its expected diagnostic kind

