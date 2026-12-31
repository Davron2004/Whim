## Why

A tile being made was named by the first three words of what the person typed ("Timer for my"), and became "Pour Timer" when the app landed (#170, #226). The app-launcher spec and system.md §3.2 already promise "the plan's proposed name", but nothing produced one. The Making page said "Making your app" as a stopgap (PR #328).

## What Changes

- The rewrite of a new app also proposes a short name, sent as an optional `name` on the rewrite response.
- The plan page shows it as its first row, "Name", which the person can change in place like the other rows.
- Make it sends the name with the build. The generator is told to use it, and the finished app has it whatever the generator declared.
- The name is kept with the attempt: its tile, the "Making Pour Timer" heading and Try again all use it, also after Whim was closed.
- Without a name that can be used everything stays as it was: three words on the tile, "Making your app", the generator's own name at the end.
- A change of an existing app proposes no name and renames nothing.

## Capabilities

### Modified Capabilities

- `generation-contract`: `name` on the rewrite response and the generate request.
- `generation-pipeline`: the name in the prompts and on the delivered record.
- `content-policy`: a build's check covers the name.
- `prompt-flow`: the name row and the Making heading.
- `pending-builds`: the record keeps the name.
- `app-launcher`: what a tile being made is called.
- `flow-benchmark`: the benchmark sends the name, as the device does.

## Impact

`contract/src/index.ts`, `src/host/launcher` (the new `proposed-name.ts`, the plan page, the attempt record), the rewrite and generate prompts, the stub server, the flow benchmark. No protocol level change, no native code, no migration. The released build 512484 ignores the field and is served as before.
