# Context chains: ci-change-classification

Three chains, run in order. Each later chain imports the rules module or extends the suite file that an earlier chain wrote, and all three touch `checks/test/acceptance.ts`, so none can run in parallel. Section 4 is the orchestrator's end-to-end check at closure, not an implementer chain.

## chain-1: scripts-classifier

- tasks: 1.1–1.4
- rationale: the rules module, the CLI that applies it and their known-answer suite share one vocabulary (globs, exceptions, verdicts, fallbacks) and one small file set.
- reads:
  - specs/ci-change-classification/spec.md: "A CI change is classified prose only…", "The classifier fails to code…", "Every push to main runs the full pipeline"
  - design.md D1, D2, D4, D6
  - research.md: Current behavior, Pure-prose globs
  - research-integration.md: Current behavior, the "Adding a repo suite" and "scripts/" bullets
  - handoff: none
- writes-contract: handoff/classifier.md
  - The rules module's exports with exact signatures, and the exception entry shape.
  - The CLI's environment inputs and outputs.
  - The suite file's path and how to add assertions to it.

## chain-2: checks-prose-reads

- tasks: 2.1–2.4
- rationale: one AST audit module plus its suite. It reuses the binding-provenance pattern, and the only file outside `checks/` it edits is the exceptions in the rules module.
- reads:
  - specs/ci-change-classification/spec.md: "Code reading a prose path fails the gate until an exception covers it"
  - design.md D5
  - research.md: Current behavior, Pattern census
  - research-integration.md: the File enumeration and Parser bullets
  - handoff: handoff/classifier.md
- writes-contract: none
- after: chain-1

## chain-3: ci-workflow

- tasks: 3.1–3.5
- rationale: the workflow edit, the shape assertions that pin its fail-closed spelling and the docs that describe it change together. The final gate-full runs here.
- reads:
  - specs/ci-change-classification/spec.md: "Required checks always conclude with an explicit verdict and fail closed", "Every push to main runs the full pipeline"
  - specs/generation-server/spec.md: "Blocking server suite in CI"
  - design.md D3, D4, D6
  - research.md: Constraints and invariants (the workflow-content tests)
  - research-integration.md: the Constraints bullets, Integration points, Risks (the harness.md row)
  - handoff: handoff/classifier.md
- writes-contract: none
- after: chain-2

## chain-4: review-fixes

- tasks: 5.1–5.5
- rationale: every review fix lives in the same classifier, workflow and detector files as chains 1–3. Splitting them would mean two chains editing the same files.
- reads:
  - specs/ci-change-classification/spec.md, all requirements as amended after the review
  - design.md D8–D11
  - handoff/classifier.md
  - the reviewer findings, quoted in the dispatch
- writes-contract: none
- after: chain-3
