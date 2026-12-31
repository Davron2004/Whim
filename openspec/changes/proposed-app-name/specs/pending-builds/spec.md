## MODIFIED Requirements

### Requirement: A pending-build record is created at generation start

The host SHALL write a persisted pending-build record the moment a generation request starts, before any terminal event arrives. The record MUST carry the up-front launcher id allocated for the attempt and a working title derived from the user's prompt, and the name on the plan of a new app when it has one, which Try again asks for again. For a change of an app it SHALL also carry, from before the request is sent, the collections and fields the request names as stored or declared, for the landing to compare the app's store with (`app-data-copy`).

#### Scenario: Starting a generation writes a record

- **WHEN** the user approves the plan and a generation request is sent
- **THEN** a pending-build record exists carrying the launcher id allocated for this attempt and a prompt-derived working title, before any `stage`, `result`, or `failure` event has arrived

#### Scenario: The name outlives Whim

- **WHEN** Whim is closed while "Pour Timer" is being made, and Try again is tapped after the next launch
- **THEN** the stopped tile reads "Pour Timer", and the new request carries that name
