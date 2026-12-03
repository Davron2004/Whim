# Progress: ci-change-classification

## Ledger
- 2026-12-03 run-start: staging `integration/ci-change-classification` cut from MAIN_TIP 478100af (local main = origin/main 9f847728 + the proposal commit). Chains are sequential: chain-1, then chain-2, then chain-3. Section 4 is the orchestrator's end-to-end check at closure.
- 2026-12-03 dispatched chain-1 (scripts-classifier): BASE e80225e0, worktree .claude/worktrees/ci-change-classification-chain-1, branch chain/ci-change-classification-chain-1.
- 2026-12-03 chain-1 report: complete, GATE PASS, commit f86b55df. Deviations (all A): `-z` diff parsing; `.d.mts` types file + `exceptionFor` export; `readBy` names a repo-relative reader file; only missing commits are answered in-classifier, other git failures fall to the outer catch (`kind=code`); push to a non-main, non-integration branch is `code`. Red-check 1.4: (a) unmatched→prose fails 2 tests; (b) catch writes nothing fails 2 tests. Integrity OK (6 files), ratchet PASS, no attribution trailers. Merged onto staging; 1.1–1.4 ticked.
- 2026-12-03 chain-1 regate-pass (FAST GATE PASSED on c2c7d6ec); worktree and branch removed.
- 2026-12-03 dispatched chain-2 (checks-prose-reads): BASE 9233e1b55226126270b4d342a8cebc8eb825efcb, worktree .claude/worktrees/ci-change-classification-chain-2.
- 2026-12-03 chain-2 report: complete, GATE PASS, commit 76ebcdda. Deviations (all A, accepted):
  - `auditSource(file, text, options)` argument order.
  - Same-file parameter flow (`readRepoFile('docs/deploy.md')`). Required for the deploy.md finding; it also finds `committed('docs/store/…')`.
  - The detector no longer counts a join/resolve that feeds a write call. This is a detector false-positive fix, not an exception (scratch-tree writes in the change-classification, prompts and removal-ratchet tests).
  - New exception: `.claude/agents/**` (read by `scripts/sync-codex.mjs`).
  - Red-check 2.4: removing the sdk-reference exception failed the real-repo test naming `inputs.ts:42,50,93`.
  - Known gap: `palette.json` is reached only by cross-file flow and is not detected. The exception stays; the spec requirement was reworded to say so, and the rules-module annotation is carried to chain-3 as a task note.
  - Integrity OK (4 files), ratchet PASS, no attribution trailers. Merged; 2.1–2.4 ticked.
- 2026-12-03 chain-2 regate-pass; worktree and branch removed.
- 2026-12-03 dispatched chain-3 (ci-workflow): BASE d4f032b6caf740c704b9349f659d9450e61cca2f, worktree .claude/worktrees/ci-change-classification-chain-3.
- 2026-12-03 chain-3 report: complete, GATE PASS, commits dc37ce7d and a961b070; targeted `server:test --only deploy-config` passed. Deviations (all A, accepted):
  - The quality-gate checkout and setup-node steps are unguarded; isolation-suite guards its own.
  - The 3.3 red-checks are also kept as permanent in-memory mutant tests, plus a job-level-`if` mutant.
  - Extra shape pins: the `CLASSIFY_*` env, `fetch-depth: 0`, the `kind` output, the push branches, the reduced commands, and the exact guard-line spelling.
  - A lint follow-up commit.
  - Integrity **exit 3 (tamper)** on `invariants/sandbox-isolation/README.md`, a one-line doc edit that task 3.4 asked for. Escalated to the owner, who **approved** it (2026-12-03). Ratchet PASS, no attribution trailers. Merged; 3.1–3.6 ticked.
