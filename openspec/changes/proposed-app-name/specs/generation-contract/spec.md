## ADDED Requirements

### Requirement: A new app's proposed name travels out and back
`RewriteResponse.name` SHALL be the optional name the plan proposes for a new app, and `GenerateRequest.name` the optional name the person approved. Both SHALL be read by the one rule the device reads them by: one line without quotation marks, control, direction or other invisible characters, at most 24 characters, with at least one letter or digit. A value that isn't such a name SHALL be read as absent and SHALL NOT refuse the message. `name` SHALL mean nothing beside `GenerateRequest.app`. The field SHALL NOT raise the protocol level: a client that doesn't know it strips it, and a request without it is served as before.

#### Scenario: A usable name
- **WHEN** a message carries `name` as `“Pour\nTimer”`
- **THEN** it is read as `Pour Timer`

#### Scenario: Not a name
- **WHEN** a message carries a `name` of 25 characters, an empty one, `null` or a number
- **THEN** the message validates and carries no name

#### Scenario: The released app
- **WHEN** a client from before the field gets a rewrite response with a `name` and sends a generate request without one
- **THEN** its plan and its build work as before, and the generator names the app

## MODIFIED Requirements

### Requirement: Generation request and rewrite shapes
The contract SHALL define `GenerateRequest` (`prompt`, optional `clarifications`, optional `name`, optional `app` carrying the current `source`, the
`manifest`, the `schema`, the `appliedSchema` and the `declaredFields` for the edit flow — full re-send per Model 1, never wire
diffs) and `RewriteRequest`/`RewriteResponse` (`prompt` plus optional `clarifications` and optional `app` in, `rewrittenPrompt` plus optional `name` and optional `plan` out).

`clarifications` SHALL be an optional list of `{ id, question, choices, other?, decide? }` entries — the answers the user gave to the clarify exchange's questions, carried by value so the server holds no per-device state between calls. `choices` is the list of picked options (at most one for a `select: 'one'` question), `other` is the user's typed answer (1–200 characters), and `decide: true` means the user asked Whim to decide that question. An entry SHALL carry either `decide: true` with no choices and no `other`, or at least one choice or an `other`. Its absence and an empty list SHALL both mean "the user answered nothing", which is a legitimate, common state.

`RewriteRequest.app` SHALL be an optional context object `{ name, collections? }`, where `name` is the app's current display name and `collections` is an optional list of `{ name, fields }` carrying collection and field **display names only**. Its presence means "this rewrite describes a change to an existing app"; its absence means a new app. It SHALL NOT carry source, bundle text, burned ids, applied schemas, record contents, or any device-side identity — the rewrite turn answers in the user's own words and needs no more than names, and the payload stays small enough to ride the unary request.

`RewriteResponse.plan` SHALL be an optional ordered list of `{ label, text }` rows — the plan the device renders as its approval gate. When it is absent the device renders `rewrittenPrompt` as a single row, so a server that returns no rows stays conforming.

Within `app`, `source` SHALL be **optional**: it carries the app's original TypeScript when the device has
it, and is absent for a pre-existing install whose snapshots predate source tracking. Its absence means
exactly "the device has no original source for this app", and a conforming server SHALL regenerate under
the supplied `manifest`/`appliedSchema` rather than treat compiled output as source. `manifest` and
`schema` remain required within `app`.

`app.appliedSchema` SHALL be optional, carrying the **accumulated** applied-schema union of the
database the app writes to — the storage group's `_meta` union, not the app's own snapshot artifact
(decision #52 D5); for a change on a copy that starts fresh, whose database does not exist yet, what the version it is
made from makes of an empty one (`linked-apps`). It is the diff baseline the harness's schema checks run against and the source of the
burned-ID allocation floor; when it is absent the baseline is the empty applied schema. It SHALL hold only
what the database holds, as the storage engine keeps it: `collections`, each with its burned `id` and its `active` and `retired` columns of
`{ id, type }`. A request with any other shape is refused as `invalid_request` before admission.

`app.declaredFields` SHALL be an optional list of `{ collection, id, type }`: the fields a saved version of
the app (or of an app sharing its store) declares that `appliedSchema` does not hold — a version delivered
and never opened, or one a rollback left behind (decision #82). Each is a burned id with a fixed type: the
allocation floor counts it and a candidate reusing it with another type is refused, while a candidate that
names it still needs a default (the database has no column for it) and none is required to keep it. A
collection only these fields name is burned as well (static-checks says when its id may be reused, and which of its fields then need no default). A
server built before the field strips it, since `app` is not strict, and checks against `appliedSchema` alone.
Each `collection` and `id` SHALL be a burned id in the storage engine's alphabet (one lowercase letter, then
digits) and each `type` one of the engine's closed field types, both taken from the engine's own contract,
and the list SHALL hold at most 512 entries; a request outside these bounds is refused as `invalid_request`
before admission, with no stream opened. A device that finds more than 512 SHALL send the newest 512 (newer versions first, then higher ids)
and log one warning, so the app can still be changed.

#### Scenario: Edit flow carries full source
- **WHEN** a client builds a `GenerateRequest` for editing an existing app whose original source it holds
- **THEN** the schema accepts the complete current source text (not a diff) inside `app`

#### Scenario: Edit flow without tracked source still validates
- **WHEN** a client builds a `GenerateRequest` for an app whose snapshots carry no original source
- **THEN** the request validates with `app.source` absent, and `app.manifest` and `app.schema` still present

#### Scenario: Applied schema is a distinct field from the app's own schema
- **WHEN** `GenerateRequest` is inspected
- **THEN** `app.schema` (the app's declared artifact) and `app.appliedSchema` (the database's accumulated
  union) are separate optional-vs-required fields that can legitimately differ

#### Scenario: Declared fields ride beside the applied schema
- **WHEN** a client builds a `GenerateRequest` for an app a saved version of which declares a field its database does not hold
- **THEN** the request carries that field in `app.declaredFields` and not in `app.appliedSchema`, and a request carrying a field a server does not know still validates there, the field stripped

#### Scenario: Declared fields outside the engine's vocabulary are refused
- **WHEN** a `GenerateRequest` carries more than 512 declared fields, a declared id or collection outside the burned-id alphabet, or a declared type outside the closed field-type set
- **THEN** the server answers one `400` `invalid_request` before admission, opens no stream and spends no generation

#### Scenario: A malformed applied schema is refused
- **WHEN** a `GenerateRequest` carries an `appliedSchema` with no collection list, a collection without its columns, or an id or type outside the engine's vocabulary
- **THEN** the server answers one `400` `invalid_request` before admission

#### Scenario: An app with a long history can still be changed
- **WHEN** the saved versions of an app declare 513 fields its database does not hold
- **THEN** the device sends the newest 512 and logs one warning, and the request is admitted

#### Scenario: A generation carries the answers the user gave
- **WHEN** a client builds a `GenerateRequest` after a clarify exchange the user answered
- **THEN** the request validates with each answered question's `id`, `question` and its `choices`, `other` or `decide` inside `clarifications`

#### Scenario: A delegated question carries nothing else
- **WHEN** a clarification carries `decide: true` together with a choice or an `other`
- **THEN** parsing fails

#### Scenario: A rewrite for an existing app validates with its context
- **WHEN** a client builds a `RewriteRequest` for a re-prompt of an installed app
- **THEN** the request validates with `app.name` and the app's collection and field display names inside `app.collections`

#### Scenario: A rewrite context carries no source and no ids
- **WHEN** a `RewriteRequest` carrying `app` is inspected
- **THEN** it has no source, no bundle, no burned collection or field ids, and no record contents

#### Scenario: A rewrite without app context still validates
- **WHEN** a `RewriteRequest` carrying only `prompt` is parsed
- **THEN** it validates, and the server treats it as a new-app rewrite

#### Scenario: A rewrite without plan rows still validates
- **WHEN** a `RewriteResponse` carrying only `rewrittenPrompt` is parsed
- **THEN** it validates, and a client renders the single row
