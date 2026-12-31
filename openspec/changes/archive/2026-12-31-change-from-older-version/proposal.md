## Why

A person who went back to an older version and asked for a change got a second app that quietly shared its saved data with the first: deleting a row in one deleted it in the other, and the tile said "Copy", the word for apps that share nothing (#184). And because a change remembered nothing about the version it was made from, going back or forward in History while it was being made decided where it landed (#211). The same gap made a change that had landed just before Whim was killed read as one that didn't work, and Try again made it a second time.

The owner's direction in decision #82 answers the first: say the app is on an older version, and let the person choose.

## What Changes

- A change records the version it is made from, from the request to the landing. It lands after that version, decided and written in one step, whatever the app has gone to meanwhile.
- When the app is on an older version, a page in the making sheet asks where the change should go before anything is sent: the newest version, which the app goes to first, or a copy of the version it is on. The words are kept either way.
- The copy asks "Copy the data, or start fresh?" once, as the sheet's next page, when the app has saved data. The copy, its data and its first change become an app in one write.
- A change that landed before Whim was killed is settled as delivered at the next launch.
- **BREAKING** for `linked-apps`: nothing creates a storage group any more. Apps an older Whim put in one keep sharing exactly as they do; their tiles read "Shares data", and History and Ready name the other app.

## Capabilities

### Modified Capabilities

- `prompt-flow`: the older-version page; delivery follows the version the change was asked on.
- `linked-apps`: rewind continuations end; existing groups are kept and said.
- `app-launcher`: the tile label, the running app while a copy is made, delivery verbs.
- `version-history`: "Change it" on an older version; the sharing line.
- `pending-builds`: the record's base version and copy, and the launch-time settlement of a landed change.
- `app-data-copy`, `mini-app-storage`: a change asked for on a copy.

## Impact

`src/host/launcher` (`store-access.ts`, `build-lifecycle.ts`, `pending-builds.ts`, `prompt-flow.ts`, `generation-request.ts`, `LauncherRoot.tsx`, the new `OlderVersionPage.tsx`), `docs/design/system.md`. No wire change, no native code, no migration: a record written before this change has no base version and behaves as it did.
