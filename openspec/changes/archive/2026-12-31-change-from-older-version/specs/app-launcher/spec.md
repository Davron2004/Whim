## RENAMED Requirements

- FROM: `### Requirement: A copy and a rewind continuation both read Copy`
- TO: `### Requirement: A copy reads Copy and an app that shares data reads Shares data`

## MODIFIED Requirements

### Requirement: Forking creates an independent launcher entry

The launcher SHALL offer "Make a copy" on every installed app (tile menu, and History for any version). Before creating the copy the launcher MUST ask "Copy the data, or start fresh?" (owner ruling 2026-10-09; skipped, starting fresh, when the original's store holds no user data; a copy made with "Copy the data" holds what it was given). The copy MUST appear as a new launcher entry carrying its provenance, MUST start from the chosen version's bundle, MUST evolve independently, and MUST have its own user data store under its own storage-engine appId (#43b) — either a one-time copy of the original's data (change `copy-app-data`) or empty. A copy never shares data with its original. A toast "Copy made" SHALL offer Open. While a copy is being made the app's tile SHALL read busy and open no menu, so a second copy of that app cannot start until the first settles; a copy that cannot be made SHALL say so in one toast and add no tile.

#### Scenario: A fork runs independently of its original

- **WHEN** the user makes a copy of an installed app and opens it
- **THEN** the copy runs the same bundle as the original at that version but writes to its own storage; data entered in either never appears in the other

#### Scenario: The copy-or-fresh question is asked

- **WHEN** the user taps "Make a copy" on an app that has saved data
- **THEN** a sheet asks "Copy the data, or start fresh?"; either answer creates a copy with its own storage, and no option shares data with the original

#### Scenario: Nothing to copy

- **WHEN** the user taps "Make a copy" on an app that has never saved any data
- **THEN** no question is asked and the copy starts fresh

#### Scenario: A second copy cannot start mid-copy

- **WHEN** a copy of an app is still being made and the user long-presses that app's tile
- **THEN** the tile reads busy, no menu opens, and only one copy is made

### Requirement: Version-store access for the prompt flow's delivery stays behind StoreAccess
The launcher SHALL deliver a generated app (install a new entry, or land a change on the app or on a copy of it) exclusively through `StoreAccess` wrapper methods; no launcher component may hold or call a raw `VersionStore` handle. Each wrapper SHALL apply the existing ensure-lineage discipline.

#### Scenario: Delivery only through StoreAccess
- **WHEN** the prompt flow installs an app or lands a change after a successful generation
- **THEN** every store interaction goes through a `StoreAccess` method that ensures the entry's lineage first

### Requirement: A copy reads Copy and an app that shares data reads Shares data
A launcher entry made from another entry, by Make a copy or by a change asked for on a copy, SHALL show "Copy" as its tile label. An entry that shares its saved data with another installed app SHALL show "Shares data" instead (`linked-apps`), so "Copy" always means an app with data of its own.

#### Scenario: Changing a copy of an older version
- **WHEN** the person asks for a change on a copy of an older version and it lands
- **THEN** the new tile reads "Copy"

#### Scenario: Make a copy
- **WHEN** the person makes a copy of an app with Make a copy
- **THEN** the new tile reads "Copy"

#### Scenario: An app from an older build that shares
- **WHEN** Home shows an app that an older build made to share another's saved data
- **THEN** its tile reads "Shares data", and a screen reader says "Water Counter, shares data"

### Requirement: Each version keeps its own manifest and schema
Every version `StoreAccess` saves SHALL keep, beside its bundle, the app's host-held manifest and, when declared, its schema artifact. Using an older version, copying from a version, and a change landing on a copy of an older version SHALL run the entry with that version's own manifest and schema, keeping the host's fields (app id, name, tile). The schema applied to saved data SHALL stay the accumulated union (additive-only evolution).

#### Scenario: An older version runs with its own capabilities
- **WHEN** version 1 of an app declares storage, version 2 declares none, and the user uses version 1
- **THEN** version 1 runs with storage granted and reads the data saved before version 2

#### Scenario: Going back runs no migration
- **WHEN** the user uses a version whose schema lacks fields a newer one added
- **THEN** no migration runs and nothing is deleted: those fields stay stored, unread, until a version that names them runs again

#### Scenario: A copy runs the manifest of the version it was made from
- **WHEN** the user makes a copy from version 1 while version 2 is current
- **THEN** the copy runs with version 1's manifest and schema, and the original keeps version 2's

#### Scenario: A version saved before manifests were kept (known limitation)
- **WHEN** the user uses a version saved before versions kept their manifest
- **THEN** it runs with the record the entry has now, and nothing errors; its own manifest is not known (accepted pre-release: no tester builds hold such versions)

#### Scenario: A change from an older version never reuses a later version's field ids
- **WHEN** a later version declared a field the saved data does not hold yet (it was never opened), and the user changes the app from an older version
- **THEN** the change request sends that field as a declared field beside the store's own applied schema; the burned-ID floor counts it, a field reusing its id with another type is refused, while the older version's own schema, which never names it, is accepted

#### Scenario: Reusing a never-opened version's field still needs a default
- **WHEN** that change names the later version's field with its declared type and no default
- **THEN** the change is refused before delivery with `missing_default`, as the store would refuse to open it, and is accepted with a default

#### Scenario: A change describes the code it sends
- **WHEN** the user uses version 1, goes back to Home, taps Undo on Home's toast (Home not yet refreshed) and then Change it, or taps "Ask Whim to fix it" on an app whose saved record lags the version it runs
- **THEN** the change request carries the active version's source with that version's own manifest and schema, read together, never the caller's copy of the record

#### Scenario: A change follows the active version
- **WHEN** a running app still shows an older version because a change landed and was not reloaded, and the user asks for another change
- **THEN** the change is made from the active version, which is the app's newest, so the landed change is kept (a crash of that older version offers Reload instead of "Ask Whim to fix it", since its error is not the active version's)

### Requirement: Tiles show their state

The grid SHALL render one tile per installed app and per applicable pending-build record, with the states of `system.md` §3.2: being made (`ember-soft` with the ember following the stream, "Making…"), queued ("Waiting…"), failed (ember out, badge, "Didn't work"), stopped ("Stopped"), needs update ("Needs update"), changing (the app's tile with an ember ring, "Changing…"), change failed (badge, "Change didn't work"), copy ("Copy"), example ("Example") and an app that shares its saved data ("Shares data"). A tile being made or changed whose stream sent no progress event for 40 s SHALL read "No progress" in place of "Making…" or "Changing…", on its state line and in its accessibility label, besides its stuck light. A state line SHALL wrap onto as many lines as it needs rather than be cut. A tile being made SHALL NOT launch an app. Its name SHALL be the plan's proposed name, else the description's first three words without a leading article; a copy being made SHALL have the name of the app it is of. Failed and stopped attempts older than a day SHALL collapse into one tile at the end of the grid.

#### Scenario: A change in flight shows on the app's own tile

- **WHEN** the user changes an installed app and returns to Home
- **THEN** the app's own tile shows the ember ring and "Changing…", and no separate tile appears

#### Scenario: A stalled make says so in words

- **WHEN** a make's stream sends no progress event for 40 s while Home shows its tile
- **THEN** the tile's ember is stuck, its state line reads "No progress" and a screen reader reads "Pour Timer, no progress"

#### Scenario: Old attempts collapse

- **WHEN** two failed attempts are more than a day old
- **THEN** one tile reading "2 didn't work" sits at the end of the grid and opens a list of them

### Requirement: Changing an app keeps it running and offers Reload

While a change to an open app is being made the app SHALL stay open on its current version and the orb's ember SHALL follow the stream. When the change lands a toast "<name> changed" SHALL offer Reload, which recreates the realm on the new version; nothing SHALL reload by itself. If the toast is missed, the orb's `ember` dot and the Whim sheet's "New version ready · Reload" row SHALL stay until the person reloads or reopens the app. A change asked for on a copy of the open app SHALL leave the app running as it is: the orb SHALL follow it, the Whim sheet SHALL say "Making your copy…" with Stop, and when it lands the orb SHALL get its `ember` dot and the toast SHALL offer Open, never Reload. A failed change SHALL show a `danger` dot and a toast "The change didn't work" with See why.

#### Scenario: Typing is never lost to a change

- **WHEN** a change lands while the person is typing in the app
- **THEN** the app keeps running unchanged until they tap Reload

#### Scenario: A copy is ready while its app is open
- **WHEN** a change asked for on a copy of the open app lands
- **THEN** the app keeps running, "Your copy of Pour Timer is ready" offers Open, and no "New version ready" row shows
