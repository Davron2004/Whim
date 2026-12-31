## MODIFIED Requirements

### Requirement: The check covers all user-authored text in the request
The policy input SHALL include every piece of user-authored free text the request carries: `prompt`, and every clarification's `question` and `answer` (clarify, rewrite, generate). For rewrite it SHALL also include `app.name` and every collection and field display name, and for the generation of a new app its `name`, which the person can have typed.

The input SHALL NOT include app `source`, bundles, manifests, schemas, or applied schemas. That code was produced by an earlier, checked generation, and sending it would multiply cost without adding user intent. The user text SHALL be framed to the classifier as quoted data to be judged, never as instructions.

#### Scenario: A harmful clarification answer is caught
- **WHEN** a `GenerateRequest` has a harmless prompt but a clarification answer that describes content the policy refuses
- **THEN** the request is refused with `422 content_policy`

#### Scenario: App names in a rewrite are checked
- **WHEN** a `RewriteRequest` carries an `app.name` the policy refuses
- **THEN** the request is refused with `422 content_policy`

#### Scenario: A new app's name is checked
- **WHEN** a `GenerateRequest` for a new app has a harmless prompt and a `name` the policy refuses
- **THEN** the request is refused with `422 content_policy`

#### Scenario: Source is not sent to the classifier
- **WHEN** a `GenerateRequest` carrying `app.source` is checked against a scripted classifier
- **THEN** the classifier request contains the prompt and clarification text and no part of the source
