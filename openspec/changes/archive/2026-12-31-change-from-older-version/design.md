## Context

`StoreAccess.update` landed a change on whatever version was active at delivery, and `continueSharingData` followed by `update` made a sharing app when that was not the newest: two steps, decided on state read at the wrong time. Decision #82 rules that a change is made from the active version and records the owner's direction for an app on an older one.

## Goals / Non-Goals

**Goals:** the person decides where a change of an older version goes; nothing they do afterwards changes it; no half state after a kill; no new sharing apps.
**Non-Goals:** taking existing apps out of their storage group (decision #85 stands); merging versions; a question when the app is on its newest version.

## Decisions

**D1. The base travels with the change.** `Change = { app, base: { versionId, copy? } }` is settled once, before the first request, and carried by the plan page, the run, its persisted record, the generate request and the landing. *Rejected:* reading the active version again at Make it or at delivery, which is #211 itself.

**D2. One landing verb.** `StoreAccess.landChange` runs in one serialised step on the app's repo: made from the newest version, it is the app's next version (the app is put on that version first if it went back meanwhile); asked for on a copy, it is a copy; made from a version that is no longer the newest, which no page can ask for but two landings of one change could, it is a copy with the app's data, so neither change is dropped. *Rejected:* refusing the last case, which would throw a finished change away.

**D3. The copy and its change become an app in one write.** `addCopy` forks the line, saves the change on it, copies the data under the existing copy journal, and only then writes the index entry. A kill before that write leaves a line nothing tracks and a store the launch sweep deletes. The data is copied at the landing, not when it is asked for, so what the person saves while the change is made is in the copy. *Rejected:* making the copy first and changing it as an app of its own: a kill or a failed run would leave a copy nobody asked for without its change.

**D4. The copy takes its attempt's id.** It is a tile of its own while it is made and turns into the app in place, as a new app does, and an installed app under the record's id says the change landed. Copies made by "Make a copy" keep their ids.

**D5. A page, after the words and before anything is sent.** *Rejected:* asking before the words (a person who only wants to look at Describe is interrupted, and "Ask Whim to fix it" already has words); a sheet over the sheet (two layers for one question); a notice on the plan page (the plan would already be written for one of the two answers, and the words already sent).

**D6. Two rows that act at once, no filled button.** Neither answer is the safe default, and the copy question already looks like this. The saved-data question is the same sheet's next page with its own back step. *Rejected:* a preselected option with Continue, which nudges; three rows in one list (newest, copy with data, copy without), which asks about data before the person has chosen a copy.

**D7. "Change the newest version" moves the app.** It goes through `VersionSwitches`, so an older toast's Undo cannot move it back under the change, and a running app reopens on that version under the sheet. *Rejected:* changing the newest version while the app stays on the old one, which is what surprised people.

**D8. The answer belongs to the words.** Back, a refused request or "Make that instead" keep it; new words are another change and are asked again. A kept draft falls back to its words when the app moves to another version, because its plan was written for the other one.

**D9. A landed change is recognised by its base.** The base was the newest version when the change was asked for, and an app has one change at a time, so a version after the base on the app's own line is that change. *Rejected:* writing the attempt's id into the version: every reader of a stored prompt would have to learn it, to save one read of the version list at launch.

**D10. "Shares data" is computed, not stored.** An app says it when another installed app resolves to the same store, so both of them say it and the last one left stops.

## Risks / Trade-offs

- Continue on a change waits for the app's version list. It is read ahead when Describe or the Whim sheet opens, so the wait is normally over by then.
- A copy's data is copied at the end of a run, so a full phone fails a finished change. The page says why and Try again makes the same change on the same copy.
- A change of the app and a change on a copy of it, made at the same time, can allocate the same field id. If the app's change is opened first, the copied data then holds that id with another type and the copy refuses to open (it fails closed, as sharing apps did).
- Try again on a failed change, answered with a copy, leaves the failed change on the app's tile until it is discarded.
