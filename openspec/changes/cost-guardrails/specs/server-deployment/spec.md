## ADDED Requirements

### Requirement: Limits, credit amounts and price caps are operator values
`deploy/cloudrun/deploy.sh` SHALL forward every daily limit on builds, clarify, rewrite and queued safety checks, the credit floors and alert threshold, and both price caps from the operator values file to the server, so changing one needs a config deploy and no code edit. The deploy scripts SHALL accept them all and set none by default, leaving the server's own defaults the one source.

#### Scenario: A launch day
- **WHEN** `~/.config/whim/deploy.env` sets `WHIM_LIMIT_GENERATIONS_PER_DAY=1000` and the operator runs `deploy/cloudrun/deploy.sh --tag <the serving commit>`
- **THEN** the server runs the same image and admits up to 1,000 builds that day

### Requirement: The pages service runs at most one instance
`deploy/cloudrun/deploy.sh` SHALL deploy `whim-site` with a minimum of 0 instances and a maximum of 1.

#### Scenario: A site deploy
- **WHEN** a plain or site-only deploy runs against a fake `gcloud` that records its calls
- **THEN** the `whim-site` deploy carries `--min-instances 0 --max-instances 1`
