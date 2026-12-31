## MODIFIED Requirements

### Requirement: Tiles show their state

The grid SHALL render one tile per installed app and per applicable pending-build record, with the states of `system.md` §3.2: being made (`ember-soft` with the ember following the stream, "Making…"), queued ("Waiting…"), failed (ember out, badge, "Didn't work"), stopped ("Stopped"), needs update ("Needs update"), changing (the app's tile with an ember ring, "Changing…"), change failed (badge, "Change didn't work"), copy ("Copy"), example ("Example") and an app that shares its saved data ("Shares data"). A tile being made or changed whose stream sent no progress event for 40 s SHALL read "No progress" in place of "Making…" or "Changing…", on its state line and in its accessibility label, besides its stuck light. A state line SHALL wrap onto as many lines as it needs rather than be cut. A tile being made SHALL NOT launch an app. Its name SHALL be the one on its plan (`prompt-flow` "The plan proposes the app's name"), which the finished app keeps, else the description's first three words without a leading article, 30 characters at most and none cut in half; a copy being made SHALL have the name of the app it is of. Failed and stopped attempts older than a day SHALL collapse into one tile at the end of the grid.

#### Scenario: A change in flight shows on the app's own tile

- **WHEN** the user changes an installed app and returns to Home
- **THEN** the app's own tile shows the ember ring and "Changing…", and no separate tile appears

#### Scenario: A tile keeps its name

- **WHEN** "A timer for my pour over" is made with "Pour Timer" on its plan
- **THEN** the tile reads "Pour Timer" while it is made and after the app lands, never "Timer for my"

#### Scenario: A stalled make says so in words

- **WHEN** a make's stream sends no progress event for 40 s while Home shows its tile
- **THEN** the tile's ember is stuck, its state line reads "No progress" and a screen reader reads "Pour Timer, no progress"

#### Scenario: Old attempts collapse

- **WHEN** two failed attempts are more than a day old
- **THEN** one tile reading "2 didn't work" sits at the end of the grid and opens a list of them
