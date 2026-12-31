## RENAMED Requirements

- FROM: `### Requirement: Successful generation is delivered per the app's rewind state`
- TO: `### Requirement: Successful generation is delivered where the change was asked for`

## MODIFIED Requirements

### Requirement: Successful generation is delivered where the change was asked for
On a `result` terminal event the generated app SHALL be delivered as a new launcher entry when no app is being changed, and otherwise from the version the change was made from, which the attempt SHALL carry from before its first request: as that app's next version when that version is the app's newest, or as a new app when the change was asked for on a copy. The version that is active at delivery SHALL NOT decide it. Deciding and writing SHALL be one serialized step, so a version switch lands before it or after it. A change made from a version that is no longer the newest SHALL land on a copy with the app's data, never on top of a version it was not made from. A copy, its data and its change SHALL become an app in one write.

#### Scenario: New app delivery
- **WHEN** a generation started from the home screen's create affordance succeeds
- **THEN** a new launcher entry is installed from the delivered app

#### Scenario: A change of the newest version
- **WHEN** a change made from an app's newest version succeeds
- **THEN** the same launcher entry gains a version after it; no new entry is created

#### Scenario: The person goes back while the change is made
- **WHEN** a change is made from version 3 of 3, the person uses version 1 in History, and the change then lands
- **THEN** it is version 4 of the same app, after version 3; the app is on it, versions 1 to 3 are still listed, and no second app appears

#### Scenario: The person goes forward while a copy is changed
- **WHEN** a change is asked for on a copy of version 1 of 3, the person uses version 3 in History, and the change then lands
- **THEN** a new app holds version 1 and the change; the original is on version 3 with no version added

#### Scenario: Killed between the copy and the change
- **WHEN** Whim is killed after the copy's data was written and before its app entry was
- **THEN** the next launch shows no copy and keeps none of its data, and the attempt reads stopped, with Try again making the same change on the same copy

### Requirement: The making flow is one sheet with four pages

Making or changing an app SHALL happen in one large sheet over the current screen with the pages Describe, Plan, Making and Ready (or Failure), with no step indicator; a change of an app on an older version adds one page between Describe and Plan; each page SHALL start its headline at the same height. Forward movement SHALL be gated by one bottom action: `Continue` on Describe, `Make it` (or `Make the change`) on Plan, both `ember`. Back on Plan SHALL return to Describe with the text and answers kept. A busy action SHALL keep plain words, never a bare spinner. The sheet SHALL be keyed by the run's own journal id, so a page never shows another run's progress.

#### Scenario: Two runs never cross

- **WHEN** two runs are in flight and the user opens the second run's tile
- **THEN** the Making page shows only that run's steps, time and queue position

#### Scenario: Describe opens with the keyboard

- **WHEN** the user taps the composer
- **THEN** the sheet shows "What should it do?" with the field focused and Continue above the keyboard

### Requirement: Leaving the making sheet keeps the run and the draft

Closing the sheet (close button, back, drag or scrim) SHALL never cancel a run: on Making it SHALL collapse into the run's tile, which keeps its ember and reopens the page. Closing on Describe or Plan SHALL abort any in-flight clarify or rewrite request and keep the draft: the composer SHALL read "Continue "<start of the text>"" and reopening SHALL restore the text, the answers and any plan edits. Once the app being changed has gone to another version, its draft SHALL be the words alone: the plan was written for the other one.

#### Scenario: A closed plan comes back

- **WHEN** the user answers two questions, closes the sheet and taps the composer again
- **THEN** the Plan page returns with the same text and answers, and the abandoned rewrite was aborted

#### Scenario: The app went back since the plan was left
- **WHEN** the person closes the sheet on a change's plan, uses an older version in History and chooses Change it
- **THEN** Describe opens with the words, and Continue asks where the change should go

### Requirement: The Ready page opens the app or returns home

When a run delivers with the sheet open, the Ready page SHALL show the 96 pt tile, the app's name, the person's words, "It's on your home screen." (after a change, "It opens with your change."), the apps it shares its saved data with when there are any (`linked-apps`), `Open it` in the app's tint and `Done` (plain). `Open it` SHALL launch the app; `Done` SHALL return to Home. When it delivers with the sheet closed, Home SHALL show the toast "<name> is ready · Open", or over a running app the orb SHALL get its `ember` dot. Ready SHALL NOT run the app before it is opened.

#### Scenario: Open launches the app

- **WHEN** the user takes `Open it`
- **THEN** the delivered app opens from its tile

#### Scenario: Ready after a change

- **WHEN** a change to an app on the home screen delivers with the sheet open
- **THEN** the Ready page reads "It opens with your change." in place of "It's on your home screen."

## ADDED Requirements

### Requirement: A change asked for on an older version says so before anything is sent
When the person asks for a change while the app is on a version that is not its newest, the making sheet SHALL show a page before any request about the change is sent: "You're on an older version", the words quoted, which version of how many the app is on, and two choices as rows that act at once. "Change the newest version" SHALL put the app on its newest version, reopening it there when it is running, and continue with a plan for that version. "Change a copy of this one" SHALL continue with a plan for a new app made from the version the app is on. When the app has saved data the copy SHALL ask "Copy the data, or start fresh?" once, as the next page of the same sheet, never as a sheet over it. The words SHALL be kept whichever is chosen, one step back and when the sheet is closed. The page SHALL come first from every place a change starts: the tile menu, History, the Whim sheet, "Ask Whim to fix it", and Try again on a change that failed. On the newest version nothing SHALL be asked.

While a change is made on a copy, the copy SHALL be a tile of its own named as the app, the app's own tile SHALL read as ever, and the plan and Making pages SHALL say "Changing a copy of <name>". When it lands with the sheet closed, on Home or over the app it was asked for on, a toast "Your copy of <name> is ready" SHALL offer Open. A copy that cannot be made SHALL say why on the Failure page, without advising to reword.

#### Scenario: The newest version is changed
- **WHEN** an app is on version 2 of 3, the person asks for a change and chooses "Change the newest version"
- **THEN** the app goes to version 3, and only then are the words sent, with version 3's description and code

#### Scenario: A copy is changed
- **WHEN** an app is on version 2 of 3, the person asks for a change, chooses "Change a copy of this one" and makes it
- **THEN** a new app with data of its own holds version 2 and the change, and the first app is still on version 2 of 3

#### Scenario: The data question is part of the same sheet
- **WHEN** that app has saved data
- **THEN** the sheet's next page asks "Copy the data, or start fresh?", Android back returns to the choice, and the copy gets its data as the change lands

#### Scenario: The app cannot go to its newest version
- **WHEN** the person chooses "Change the newest version" and that version cannot be read
- **THEN** the page stays with the words, says so, and nothing was sent

#### Scenario: Try again after going back
- **WHEN** a change failed, the person has gone back to an older version since, and taps Try again
- **THEN** the page asks where the change should go, over its words

#### Scenario: Nothing to ask
- **WHEN** a running app still shows an older version because a change landed and was not reloaded, and the person asks for another change
- **THEN** no page is shown: the app is on its newest version, and the change is made from it
