## ADDED Requirements

### Requirement: A new app is named on its plan and delivered under that name
The rewrite turn for a new app SHALL ask for a name beside the prompt and the plan: one to three words, at most 24 characters, in the request's language, saying what the app is for, or the person's own name for it when they gave one. A change SHALL be asked for none, and one the model gives anyway SHALL be dropped. A missing or unusable name SHALL cost no second model call. When a generate request for a new app carries a name, the generate turn SHALL be told to declare exactly that name, quoted as data, and the delivered record and its summary SHALL carry it whatever the source declares, at the cost of no repair turn. The stub server SHALL propose a name and deliver its app under the name it is asked for.

#### Scenario: The generator picked another name
- **WHEN** a request named "Pour Timer" gets a source that declares "Coffee Countdown"
- **THEN** the delivered record is named "Pour Timer", and no repair turn runs

#### Scenario: A change is not renamed
- **WHEN** a request with `app` also carries a `name`
- **THEN** the prompt doesn't mention it, and the record has the name its source declares

#### Scenario: The model gives no usable name
- **WHEN** the rewrite reply has its plan and a 30-character name
- **THEN** the response carries the plan and no `name`, after one model call

## MODIFIED Requirements

### Requirement: The delivered app record is harness-validated

The `WireAppRecord` a run delivers SHALL be assembled only from harness outputs: `name`, `manifest`, and
`schema` SHALL come from the check report's statically extracted `defineApp` argument, and `bundle` and
`sourceMap` SHALL come from building the candidate under the production bundle contract. The pipeline SHALL
NOT re-parse the source for manifest data, ask the model to restate the manifest, or accept a manifest from
any other source — there is exactly one extraction. The one exception is the name of a new app whose request
carries one ("A new app is named on its plan and delivered under that name"). A record SHALL be delivered only for a candidate whose
check stage produced no error diagnostics and whose run report is green and untruncated.

An app's `tint` and `icon` are manifest data and SHALL follow that same single extraction: they reach the
record only from the literal `defineApp` argument the check stage already extracted, never from the model's
prose, a second parse, or anything the candidate reports at run time. The check stage SHALL resolve them
through the shared name resolver (aliases, then the deterministic fallback) and SHALL record a warning
diagnostic for every alias or fallback it applied; a tint or icon name SHALL never be an error, fail a run or
trigger a repair turn. A deprecated `tileColor` SHALL NOT be extracted or delivered, whatever its value.

#### Scenario: Manifest comes from extraction, not from the model

- **WHEN** the model's prose claims a capability the source does not declare
- **THEN** the delivered record's manifest reflects the source's `defineApp` argument, not the prose

#### Scenario: Bundle honours the production contract

- **WHEN** a delivered record's bundle is compared with the production build pipeline's output for the same
  source
- **THEN** they are byte-identical

#### Scenario: Nothing is delivered without a green run

- **WHEN** a candidate passes the check stage but its run report carries an error diagnostic
- **THEN** no `result` is emitted for that candidate

#### Scenario: The tile colour comes from the one extraction

- **WHEN** a candidate declares `tint: ['rose', 'stone']` and `icon: 'coffee'`
- **THEN** the delivered manifest carries exactly those values, and the source is not re-parsed for them

#### Scenario: A near-miss name is a warning, not a failure

- **WHEN** a candidate declares `icon: 'alert-circle'` and `tint: 'teal'`
- **THEN** the manifest carries `circle-alert` and `ocean`, two warning diagnostics are recorded, and the run is otherwise unaffected

#### Scenario: A reserved or malformed colour is dropped

- **WHEN** a candidate declares a deprecated `tileColor`, valid, malformed or equal to a reserved status hue
- **THEN** the delivered manifest carries no `tileColor`, no diagnostic is recorded for it, and the run is otherwise unaffected
