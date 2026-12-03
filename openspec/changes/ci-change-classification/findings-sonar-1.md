# Sonar findings — PR #315 (Davron2004_Whim)

- source: SonarCloud Web API (api/issues/search) for pull request #315
- gate: ERROR
- issues: 1

<!-- Mechanical lane: each finding is one open SonarCloud issue. Red check per finding: the
     PR SonarCloud quality gate; the fix must clear its cited rule at the cited location. -->

## S1 — .github/workflows/invariants.yml:130 — githubactions:S6505 (MAJOR)
Omitting "--ignore-scripts" allows lifecycle scripts to run during package installation.
