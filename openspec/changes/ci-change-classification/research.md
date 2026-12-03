# Research digest: which prose-looking files are inputs to CI (`.github/workflows/invariants.yml`)

Read-only digest. Short answer: seven files under `docs/`, plus `release/store/**`, `deploy/**` and `.github/workflows/*.yml`, are read and asserted on by CI suites. One CI check also covers every tracked file, so even a pure-prose diff can fail it. A second digest (`research-integration.md`) covers where the change attaches.

## Relevant files
- `.github/workflows/invariants.yml` — two jobs, `quality-gate` and `isolation-suite`. No `paths` filters today.
- `server/test/deploy-config.suite.ts` — reads the workflow file itself, all of `deploy/**` and `docs/deploy.md`.
- `checks/test/repo/tracked-weight.suite.ts` — scans every tracked file (`git ls-files`).
- `scripts/lib/design-tokens.ts`, `checks/test/repo/design-system.suite.ts` — check that the generated token tables in design docs match the code.
- `scripts/release/lib/store-listing.ts`, `checks/test/release/store-listing.suite.ts` — store listing copy.
- `server/src/generation/prompts/inputs.ts`, `server/src/runtime-assets.ts` — markdown the server loads at run time.
- `src/host/launcher/test/*-ui.suite.tsx`, `src/host/launcher/test/haptics.suite.ts` — parse numbers out of `docs/design/system.md`.
- `node_modules/knip/dist/plugins/github-actions/index.js` — knip reads the workflow files.

## Current behavior: prose files that CI reads
- `docs/sdk-reference.md` (server:test): loaded at `inputs.ts:42,53`, listed in `runtime-assets.ts:14`. `prompts.suite.ts:148,627` checks it against the SDK surface; `:708` bans a "schema artifact" heading. `prod-build.suite.ts:450-451` expects boot to refuse when it is missing. `loadtest.suite.ts:224` loads it.
- `docs/content-policy.md` (server:test): loaded at `inputs.ts:117,143`, listed in `runtime-assets.ts:15`. `## Rating rule` and `## Categories` are parsed (`policy.ts:127`; `policy.suite.ts:34`). The boot self-test loads it (`lifecycle.ts:427`).
- `docs/deploy.md` (server:test): `deploy-config.suite.ts:3535` (the "Terminal failures, by reason" row must be a base filter plus a narrowing filter), `:3674` (must name the breaker alert and three env vars), `:4674-4683` (every documented variable must be accepted config; every script path it names must pass `bash -n`).
- `docs/design/system.md` (checks:test, launcher:test): `design-system.suite.ts:463,468` (token tables must not drift; `design-tokens.mjs --check`; regions at `design-tokens.ts:45,548`). launcher:test: `haptics.suite.ts:16`, `icon-ui.suite.tsx:15`, `home-grid-ui.suite.tsx:325,423`, `home-motion-ui.suite.tsx:428`, `make-it-motion-ui.suite.tsx:152`, `ready-motion-ui.suite.tsx:442`, `shell-controls-ui.suite.tsx:34`, `shell-status-ui.suite.tsx:30`, `shell-surfaces-ui.suite.tsx:74`; all 9 are wired into launcher `acceptance.ts`.
- `docs/design/mockups/index.html` (checks:test): `design-tokens.ts:46,561` (the mockup token block must not drift).
- `docs/design/system-v1/palette.json` (checks:test): `design-tokens.ts:47,565` (the whole file must not drift).
- `docs/store/review-notes.md` (checks:test): `store-listing.suite.ts:464`: every backticked control under `## 1. How to try Whim` must be a word the app shows.
- `release/store/**` (checks:test): `store-listing.ts:44-65` length limits and required files; `:149-162` no file with "url" in its name, no domain or `whim.` literals; `:170-178` no `!`, no promotional terms; `answers.md` must match the disclosure manifest; `store-listing.suite.ts:449-463` `notes.txt` paragraphs; `assets.suite.ts:102` the Play icon PNG.
- `deploy/**`, every file including `deploy/site/*.html` legal pages and `deploy/site/assets/fonts/*-OFL.txt` (server:test): `deploy-config.suite.ts:68-69` reads the tree, `:4710` lists site files; `site/build.ts:153` copies `.txt` assets; `legal-pages.ts:18,21` legal pages plus `legal-identity.json`.
- `.github/workflows/*.yml` (server:test, knip): see Constraints.
- Every tracked file (checks:test): `tracked-weight.suite.ts:81`: any file over 1 MB fails unless allowlisted (`:35`, only `package-lock.json`). Under `openspec/changes/` it also fails on png/jpg/svg/pdf/xml/txt/log/jsonl/… (`:25-28`), `*-hierarchy.json`, binaries, and JSON over 100 KB.
- Tracked text files under `ios/**` and `android/**` (checks:test): `native-config.ts:176` scans them for release literals.
- `openspec/**`: besides the validator, only tracked-weight touches it. `binding-provenance.ts:53` explicitly skips `openspec` and `docs`.

Prose read by local gates but not by CI: `evals/rubric/v1.md` (`evals/test/tier-c.test.ts:261`; `gate.sh:85`); `synthrun/test/fixtures/**/*.txt` (`flowbench.ts:26`; `gate-full.sh:40`); `.claude/agents/*.md` and the `AGENTS.md`→`CLAUDE.md` symlink (`sync-codex.mjs:43,128-134`; `gate-full.sh:46`); `src/sdk/test` reads of `system.md` and the mockup (`icons.acceptance.ts:29-30`, `theme.acceptance.ts:69`, `tints.acceptance.ts:85`; `gate.sh:83`). CI does not run sdk:test, vstore:test, evals:test, synthrun:test or sync-codex today.

## Constraints and invariants
- eslint lints JS/TS only, ignores `**/.*` (`eslint.config.mjs:52`) and `docs/design/reference/` (`:82`, the only JS under `docs/`); no markdown plugin.
- tsc includes only `**/*.ts,tsx` (`tsconfig.json:12`, `tsconfig.tests.json:4`, server/contract configs); no `.ts` under `docs/`, `openspec/`, `.claude/`.
- knip project globs are code only (`knip.json:37-58`); MDX compiler is off (no mdx dependency). Its GitHub Actions plugin parses every workflow `run:` step (`plugins/github-actions/index.js:7-9,35-39`).
- build reads only `fixtures/*.app.tsx` (`build/build.mjs:234-252`). invariants / bridge:invariants read `src/runtime/generated/runtime-artifacts.json` and `build/assemble.mjs` only. guard:metro, storage:test, bridge:test, stores:firestore:test: no prose reads. The scaffolding tripwire greps `src/` `*.ts`/`*.tsx` only.
- Workflow-content tests (server:test): **npx pins** (`deploy-config.suite.ts:3784-3826`): every non-`#` line of every workflow file matching `(?:^|[\s:;&|(`"'])(npx|bunx|npm\s+exec|npm\s+x|pnpm\s+dlx|yarn\s+dlx)(?=\s|$)` must carry `--package=<pkg>@<v>` / `-p <pkg>@<v>` equal to the lockfile version; it fires on `name:`/`if:` strings containing " npx " too. **Setup** (`:3825`): `invariants.yml` must exist and contain `runs-on:`; the lockfile must resolve `knip` and `@fission-ai/openspec`. **Playwright** (`:211-224,242-243,3855`): every `playwright@X` substring in `invariants.yml` (comments included) and every `playwright-${{ runner.os }}-X` cache key must equal the lockfile's Playwright; at least one of each. No test asserts job names, step names, triggers or `if:` conditions (`docs/harness.md:110` describes the jobs, unenforced).

## Integration points
- `invariants.yml`: `on:` block (lines 16-21); jobs at line 24 (`quality-gate`) and line 56 (`isolation-suite`).
- `openspec validate --all --strict` is already a step (line 47) via `node_modules/.bin/openspec`, so it needs `npm ci`.
- `tracked-weight.suite.ts` exports `trackedWeightFindings` (`:57`), the only whole-repo check that applies to prose diffs.

## Risks and unknowns
- Skipping checks:test on prose-only diffs drops tracked-weight: an added `.txt`/`.png`/`.xml` or >100 KB JSON under `openspec/changes/`, or any file over 1 MB (e.g. a growing `docs/decisions.md`), would reach `main` unchecked.
- `openspec/specs/staging-integration-lane/spec.md:119-140`: the closure poll needs an explicit pass or fail from every required check; a skipped job or untriggered workflow may show as "skipped" or never appear. I did not verify branch protection or how the poll treats "skipped".
- I did not verify which `docs/release/beta-2/upgrade-check/*` and `.build-pages/*.html` files are tracked; I did not check `server/test/fixtures/*.txt|*.sql` (fixtures, count as code); I did not check what SonarCloud (`.sonarcloud.properties`) reads; I did not verify how knip treats system binaries in `run:` steps.
- Greps covered `.md`, `docs`, `openspec`, `README`, `DEVLOG`, `CLAUDE`, `readdirSync`, `ls-files`, `readFileSync` across `checks/ server/ src/ scripts/ build/ invariants/ contract/ evals/ synthrun/`; reads not named by string are not covered.

## Pattern census (prose read by CI steps)
`server/src/generation/prompts/inputs.ts:42` | read | server:test. `server/test/deploy-config.suite.ts:3535,3674,4674` | read | server:test. `scripts/lib/design-tokens.ts:45-47` | read | checks:test. The nine launcher suites above | read | launcher:test. `checks/test/release/store-listing.suite.ts:464` | read | checks:test. `scripts/release/lib/store-listing.ts:149,170` | read | checks:test. `checks/test/repo/tracked-weight.suite.ts:81` | all tracked files | checks:test. `checks/test/repo/binding-provenance.ts:53` | skips docs/openspec | none.

## Pure-prose globs read by no CI step except tracked-weight
- High confidence: `DEVLOG.md`, `README.md`, `CLAUDE.md`, `AGENTS.md`; `.claude/**`, `.codex/**`, `.agents/**`; `docs/legal/**`, `docs/research/**`, `docs/security/**`, `docs/archive/**`, `docs/harness-feedback/**`, `docs/demo/**`, `docs/release/**`; `docs/{decisions,capabilities,spec,spike2-findings,harness,v1-roadmap,backlog,evals,EVIDENCE,app-corpus,sdk-gap,coding-harness-diagram,beta-readiness-*,handoff-*}.md`; `docs/design/reference/**`; `src/host/launcher/test/*.spec.md`, `invariants/**/*.md`, `scripts/ios-ui-driver/README.md`, `demo/**`.
- Medium: `docs/mascot/**`, `docs/readme/**` (binary images); `docs/design/system-v1/**` except `palette.json`; `evals/rubric/v1.md` (not CI, but `gate.sh`).
- `openspec/**` is read only by `openspec validate` and tracked-weight.
- Never allowlist: `docs/sdk-reference.md`, `docs/content-policy.md`, `docs/deploy.md`, `docs/design/system.md`, `docs/design/mockups/**`, `docs/design/system-v1/palette.json`, `docs/store/**`, `release/store/**`, `deploy/**`, `.github/**`, `ios/**`, `android/**`, `fixtures/**`, `contract/disclosure/**`, `dependency-pins.json`.

## Open questions for the planner
1. Should the prose path still run tracked-weight, given it is the only CI check prose diffs can fail?
2. How should "skipped" jobs appear to branch protection and to the closure poll's explicit-verdict rule?
3. Should prose that local gates read but CI does not (`evals/rubric/v1.md`, `.claude/agents/*.md`) be prose for CI only?
