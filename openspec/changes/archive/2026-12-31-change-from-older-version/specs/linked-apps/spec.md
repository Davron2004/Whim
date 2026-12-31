## MODIFIED Requirements

### Requirement: Storage groups are host-mediated and decided at creation
Launcher entries MAY belong to a storage group whose members share one storage-engine database, and no operation SHALL create a new membership: not "Make a copy", whichever answer the person gives (see `app-data-copy`), and not a change, wherever it lands (see `prompt-flow`). Group membership SHALL be recorded on the installed-app record at creation time and SHALL be immutable thereafter (no join/leave/unlink in v1). Entries an older build put in a group (#52's shared copies, and the apps a change to an older version used to make) SHALL keep their membership and keep working unchanged; nothing SHALL detach them or move their data automatically. The engine appId a realm is bound to SHALL resolve host-side through the storage group (founding entry's id when grouped, own id otherwise); the bundle SHALL never see, choose, or address a storage group, and no syscall SHALL gain any app- or store-addressing parameter.

#### Scenario: Shared group reads the same data
- **WHEN** app B is in app A's storage group, A writes records, and B is then launched
- **THEN** B's engine reads the records A wrote, from the same database file

#### Scenario: Ungrouped default is today's behavior
- **WHEN** an app is installed or copied
- **THEN** it is bound to its own database file

#### Scenario: Nothing joins a group
- **WHEN** the person makes a copy of app A (grouped or not) with either answer, or asks for a change on a copy of it, or changes A itself after going back
- **THEN** no new entry carries a storage group, and each new entry's engine appId is its own launcher id

#### Scenario: An entry already in a group keeps sharing
- **WHEN** entry B joined founder A's group before this change, and the launcher starts after this change ships
- **THEN** B's record still names A's group, A and B still read and write one store, and deleting either keeps the other's data intact

#### Scenario: No sandbox-visible surface
- **WHEN** the syscall surface and the bundle-visible environment of a grouped app are inspected
- **THEN** no group id, appId choice, or store-addressing parameter is expressible from inside the sandbox

### Requirement: No operation on an existing entry changes its storage group
An existing entry's storage group SHALL stay what the app index recorded when the entry was created, through every launcher operation short of deleting the entry: a change landing on it, going back to a version, a tile change, and a delete followed by Undo. An operation that rewrites the entry's record, or that reads its group to copy its data, SHALL take the group, and every other field the operation does not itself change, from the index's current record for that entry, not from the entry object its caller holds. An entry that shares a group before such an operation MUST read the same database file after it, and an entry with its own store MUST still have its own.

#### Scenario: A rebuild keeps a sharer in its group
- **WHEN** B shares founder A's group, A has saved records, and a change to B is delivered
- **THEN** B's record still names A's group and B's next launch reads the records A saved

#### Scenario: The caller's object cannot move an app between stores
- **WHEN** a rebuild is delivered with an entry object whose storage group differs from the index's record for that entry (a sharer's object with the group removed or replaced, or an ungrouped app's object with a group added)
- **THEN** the written record carries the group the index held, and the app opens the same database file as before

#### Scenario: A rebuild takes only the build from its caller
- **WHEN** a rebuild is delivered with an entry object whose name, version line, provenance, tile or creation time differs from the index's record
- **THEN** the written record differs from the index's only in what the build delivered, and the new version lands on the line the index names

#### Scenario: Going back, a tile change and Undo leave the group alone
- **WHEN** B shares founder A's group and the person goes back to an older version of B, changes B's tile, and deletes B and then taps Undo
- **THEN** after each of these B's record still names A's group and B reads the same data as before

### Requirement: A launcher record is never written for an entry the index no longer holds
A change, whether it lands on the entry or on a copy of it, a copy, going back to a version and pinning one SHALL be refused when the app index no longer holds the entry they were asked to act on. The check SHALL run inside the same serialized section as the operation's writes and before any of them, and a refused operation MUST write no launcher record, no version and no database file. A new entry whose id an installed app already uses, as its own id or as the version history or storage group it resolves to, SHALL be refused, and the app that uses it MUST keep its record, versions and data. A new entry's record SHALL become visible through one write: a process death while an entry is being added MUST leave either the whole entry or none.

#### Scenario: A build lands after its app was deleted
- **WHEN** a change to B is being made, another entry keeps B's version history alive, B is deleted and its delete completes, and the build is then delivered
- **THEN** the delivery is refused, the index holds no entry for B, no new entry was created, and no database file exists under B's id or its former group's id unless another entry resolves to it

#### Scenario: A change on a copy is not made from a deleted app
- **WHEN** a change asked for on a copy of B is being made, B is deleted and its delete completes, and the build is then delivered
- **THEN** the delivery is refused, no app, version or database file is created, and the attempt's tile says the app it was to be a copy of was deleted

#### Scenario: A copy is not made from a deleted app
- **WHEN** a copy is requested with an entry object for an app the index no longer holds
- **THEN** the request is refused before the copy journal, the version store or any database file is written

#### Scenario: A deleted app's versions stay where they were
- **WHEN** going back to a version, or pinning one, is asked for with an entry object for a deleted app whose version history a copy keeps alive
- **THEN** the request is refused, the deleted app's line stays at the version it was on, and no pin is written

#### Scenario: A new entry never overwrites one
- **WHEN** an install, or a change landing on a copy, would create an entry under an id an installed app already uses
- **THEN** it is refused, that app's record, active version and data are unchanged, and no entry is added

#### Scenario: Killed while a new entry is being added
- **WHEN** the process is killed between the writes that add a new entry to the index
- **THEN** after relaunch the index either lists the entry with its record or reports no entry for that id, and adding an entry under that id later lists it once

## REMOVED Requirements

### Requirement: Rewind continuations share by default
**Reason**: A change to an app on an older version made a second app on the same saved data without saying so (#184). The person now chooses the newest version or a copy with data of its own (`prompt-flow`).
**Migration**: None. Apps already in a storage group keep it and say so.

## ADDED Requirements

### Requirement: An app that shares saved data says so
An installed app that resolves to the same user-data store as another installed app SHALL say it shares its data: its ready tile SHALL read "Shares data", before "Example" or "Copy", and its History and the Ready page after a change to it SHALL name the apps it shares with. An app of the same name SHALL be called the other one ("your other Water Counter"). Whether an app shares SHALL be read from the stores the installed apps resolve to, so every member of a group says it and the last one left does not.

#### Scenario: Both tiles say it
- **WHEN** an older build made B by changing an earlier version of A, both named Water Counter, and Home shows
- **THEN** both tiles read "Shares data", and each one's History reads "Shares its saved data with your other Water Counter"

#### Scenario: The last member shares with nothing
- **WHEN** A is deleted and its Undo window ends
- **THEN** B's tile reads "Copy", its History names no other app, and B still opens with its data
