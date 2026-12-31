## MODIFIED Requirements

### Requirement: History is a native-stack screen with the person's words as the hero
History SHALL be pushed on the native stack with a header back control and a `Report` text button, the title "History", the app's 40 pt tile, its name in its tint, the version count and, when it shares its saved data with another app, which one (`linked-apps`). Each version row SHALL show the person's words quoted (italic, `title3`), Whim's summary, "vN · <when>" in tabular figures, a neutral kind chip with its icon, and `Current` on the active version; the rail SHALL stop at v1. Tapping a row SHALL expand it without changing the active version; at most one row is expanded.

#### Scenario: The kind is not colour-coded
- **WHEN** History lists Added, Changed and Fixed versions
- **THEN** every kind chip has the same neutral colours and differs only by icon and word

### Requirement: Using an older version is immediate and undoable
An expanded version that is not current SHALL offer "Use this version"; tapping it SHALL make that version active at once and show a toast with Undo for the Undo window (10 s): "Back on version N" when N is older than the version that was current, "Now on version N" when it is newer. Every Undo SHALL stay reachable from History after the toast ends. Later versions SHALL remain listed and usable. The Undo SHALL belong to the shell, not to History: it SHALL run whether or not History is still showing, and Home and History SHALL show the version it returns to. An Undo tapped while a copy of the app is being made SHALL be carried out once the copy is made, never dropped; an Undo from a switch that a newer switch of the same app has since replaced SHALL be dropped, so the app ends on the version the newest toast names; while that newer switch is still running the Undo SHALL wait for it, and SHALL run if it fails. The current version's expanded row SHALL offer "Change it"; when it is not the newest, the making sheet asks where the change should go before sending it (`prompt-flow`).

#### Scenario: Undo returns to the newer version
- **WHEN** the user uses version 3 of 4 and taps Undo
- **THEN** version 4 is active again and both remain listed

#### Scenario: A used version runs with its own manifest and schema
- **WHEN** the user uses a version whose manifest or schema differs from the current one's, then taps Undo
- **THEN** the app runs that version with its own manifest and schema, and after Undo with the newer version's again

#### Scenario: Moving to a newer version says so
- **WHEN** the app is on version 2 of 4 and the user uses version 4
- **THEN** the toast reads "Now on version 4", not "Back on version 4"

#### Scenario: An Undo tapped during a copy is not lost
- **WHEN** the user uses version 3 of 4, then starts a copy, and taps the toast's Undo while the copy is being made
- **THEN** once the copy is made, version 4 is active again

#### Scenario: An Undo runs after History is left, and Home follows it
- **WHEN** the user uses version 1 from History opened from Home, goes Back, and taps the toast's Undo on Home (or taps it while a copy is still being made, then goes Back)
- **THEN** the app is on the version it left, and Home shows that version's app

#### Scenario: A stale Undo never overrides a newer switch
- **WHEN** the user uses version 3 of 4, then uses version 2, and taps the first toast's Undo while the second switch is still running
- **THEN** that Undo is dropped, and the app is on version 2, as the toast showing says

#### Scenario: A newer switch that fails does not cost the earlier Undo
- **WHEN** the user uses version 3 of 4, then uses version 2, taps the first toast's Undo while the second switch is still running, and the second switch fails
- **THEN** that Undo runs once the second switch has failed, and the app is back on version 4

#### Scenario: Change it on an older version
- **WHEN** the user uses version 2 of 4, opens its row, taps "Change it" and writes a change
- **THEN** the sheet says the app is on version 2 of 4 and offers the newest version or a copy of this one, and no version is lost whichever is chosen
