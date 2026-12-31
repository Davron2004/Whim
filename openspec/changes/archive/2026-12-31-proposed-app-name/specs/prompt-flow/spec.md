## ADDED Requirements

### Requirement: The plan proposes the app's name

When the rewrite of a new app carries a usable name, the Plan page SHALL show it as the first row under "What I'll make", labelled "Name", as plain text. It SHALL edit in place like the other rows, as one line of at most 24 characters, and Save SHALL wait for text that is a name. An edited name SHALL replace the proposed one and SHALL NOT change the build prompt. The name SHALL go with the generate request, and the finished app SHALL be installed under it. Without a usable name the page SHALL have no name row and the request SHALL carry none. A change SHALL show and send none.

#### Scenario: One name from the plan to the finished app

- **WHEN** the plan for "a timer for my pour over" proposes "Pour Timer" and the person taps Make it
- **THEN** the request carries that name, and the Making page, the tile and the finished app all have it

#### Scenario: The person renames it

- **WHEN** the person changes the name to "Brew Buddy" and taps Make it
- **THEN** the request carries "Brew Buddy" and the rewrite's own prompt, byte for byte

#### Scenario: Another app has the name

- **WHEN** the proposed name is that of an installed app
- **THEN** the new app is made under it as an app of its own, and the installed one is untouched

## MODIFIED Requirements

### Requirement: The Making page shows honest progress without internals

While a run streams the Making page SHALL show the 128 pt ember (working, stuck after 40 s with no progress event, following the stream's activity), "Making <name>" with the name on the plan ("Making your app" when the plan had none, never words cut from the prompt; "Changing <name>" for a change), the person's words, the four steps (`Reading your plan`, `Writing the app`, `Checking it runs safely`, `Putting it on your home screen`) with done, current (elapsed time on it) and waiting states, one time line from `system.md` §8 chosen by elapsed time, stall and queue position, and Stop. A `repair` event SHALL add "Fixing a problem · try N of M" under the current step and move the marker down to it. Raw `token` text, raw diagnostic fields, transport wording and output-size counters SHALL NOT render. Stop SHALL end the run at once and leave a stopped tile.

#### Scenario: A slow run says so honestly

- **WHEN** 80 seconds have passed and the run is still writing
- **THEN** the time line reads "Taking longer than most. Still going."

#### Scenario: A named app

- **WHEN** the plan was approved with the name "Pour Timer"
- **THEN** the page is headed "Making Pour Timer", also when it is reopened from the tile or by Try again

#### Scenario: Waiting in line

- **WHEN** a `queued` event with two runs ahead arrives
- **THEN** the page reads "2 ahead of you.", the ember is still and dim, and Stop is available

#### Scenario: Stop after a typo costs one tap

- **WHEN** the user taps Stop right after Make it
- **THEN** the run ends and a stopped tile they can change, retry or discard is on Home
