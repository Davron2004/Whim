## MODIFIED Requirements

### Requirement: Rebuild and edit attempts carry editingAppId and spawn no ghost

When a generation is started by re-prompting an existing installed app, its pending-build record SHALL carry the version the change is made from, and the `editingAppId` of the app being edited; such a record MUST NOT cause a new ghost tile to appear on the grid. A change asked for on a copy SHALL instead carry the app it copies and what the copy's data starts as, with no `editingAppId`: it is a new app under its own launcher id, and its record is a tile, with that app's name as its working title. Both SHALL be written before the request is sent, and Try again SHALL use them. Records without them, from an older build, SHALL remain readable.

#### Scenario: Re-prompting an existing app records editingAppId

- **WHEN** the user re-prompts an existing installed app and the generation starts
- **THEN** the pending-build record for that attempt carries `editingAppId` set to the app's launcher id

#### Scenario: An edit attempt produces no separate ghost tile

- **WHEN** a pending-build record carries `editingAppId`
- **THEN** the grid shows no additional ghost tile for that record; only the existing installed tile it edits is affected

#### Scenario: A change on a copy is a tile of its own

- **WHEN** a change is asked for on a copy of version 1 of an app, with its data
- **THEN** the record names that app, version 1 and "copy", carries no `editingAppId`, and Home shows it as a tile being made beside the app's own

### Requirement: A crash inside delivery degrades to interrupted, never a lost app

The pending-build record for an attempt SHALL be deleted only after its delivery (install/update to `AppIndex` and the version store) completes successfully, except that the record of a change whose app was deleted before delivery SHALL be removed without a delivery (`AppGoneError`), and that of a change on a copy of a deleted app SHALL become `failed` and say so. If the process dies after delivery begins but before it completes, the record MUST remain and, per the launch-time demotion rule, surface as `interrupted` — the attempt is never silently lost. At launch, before that demotion, a record whose delivery is in place SHALL be settled as delivered: one that names no `editingAppId` and whose launcher id the app index holds, or one that names an app whose versions go on after the version the change was made from. Settling means that the record is deleted, its journal becomes the app's last-run report, and the installed app is left as it is.

#### Scenario: Death between the install and the settling shows the app

- **WHEN** the host process dies after a new app was written to the index and before its pending-build record was deleted, and the host relaunches
- **THEN** Home shows the installed app, no tile reads stopped, and the record is gone

#### Scenario: Death mid-delivery leaves a recoverable trace

- **WHEN** the host process dies after a `result` event arrives but before delivery (install/update) finishes, and the host relaunches
- **THEN** the pending-build record still exists and its state is `interrupted`, not deleted and not `building`

#### Scenario: An app deleted before delivery is removed without a delivery

- **WHEN** delivery finds that the launcher index no longer holds the app (`AppGoneError`)
- **THEN** no delivery happens and the pending-build record is removed, not left as `interrupted`

#### Scenario: Death between a change landing and the settling shows the change

- **WHEN** the host process dies after a change was saved as its app's next version and before its record was deleted, and the host relaunches
- **THEN** the app's tile reads as ready, the record is gone, and the change is there once

#### Scenario: A change that had not landed is interrupted

- **WHEN** the host process dies before the change was saved, whichever version the app is on
- **THEN** the record's state is `interrupted` and Try again is offered
