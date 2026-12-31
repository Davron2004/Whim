# Deploying the public server

A runbook for operating `api.whim.anycognition.ca` and `whim.anycognition.ca` (design.md D6, D17,
D19–D26). Every command below is run from a clean, pushed checkout unless it says otherwise.

## Cloud Run (production since 2026-10-07)

Production runs on Cloud Run in `WHIM_RUN_REGION` (`us-east4`), scaled to zero when idle (decisions #71, #72).
Images, Cloud Build and Firestore stay in `WHIM_GCP_REGION` (Montreal). Cloud Run refuses domain mappings
there, so the services run in Virginia. Every
section after this one but Operating describes the retired VM; its scripts stay in the repo for a
return to a VM.

```sh
deploy/cloudrun/deploy.sh                 # server image for HEAD (built unless it exists) + pages site
deploy/cloudrun/deploy.sh --tag <sha>     # server only, from an existing image (rollback, config change); purge job keeps its image
deploy/cloudrun/deploy.sh --site-only     # pages site only
```

Prefix each with `CLOUDSDK_CORE_ACCOUNT=j.ruzimetova@gmail.com` when the active gcloud account
isn't the project's owner. Values load as for the VM (`deploy/defaults.env`, then
`~/.config/whim/deploy.env`); `WHIM_GCP_ZONE` and `WHIM_STATIC_IP` are unused.

| Service | Serves | Shape |
|---|---|---|
| `whim-server` | the API host | the `deploy/Dockerfile` image, gen2, port 8787, 2 vCPU / 4 GiB, 0–1 instances, concurrency 40, 900 s request timeout |
| `whim-site` | the pages host | Caddy with the rendered site and `deploy/cloudrun/Caddyfile` baked in (`deploy/cloudrun/site.Dockerfile`), 0–1 instances |

Both run as service account `whim-run`, which holds only `secretmanager.secretAccessor` on
`whim-openrouter-api-key` and `whim-waitlist-fingerprint-key`, `logging.logWriter` and `datastore.user` (the Firestore stores below),
plus `run.invoker` on the `whim-purge` job, so Cloud Scheduler can start it as `whim-run` (section
"Firestore stores"). Both keys reach the server and the purge job as
Cloud Run secret env vars (`latest` version); adding a secret version takes effect on the next deploy.

What changed from the VM, and what it costs:

- **State lives in Firestore.** `deploy/cloudrun/deploy.sh` sets `WHIM_STORE_BACKEND=firestore`, so
  the usage ledger, reports, beta waitlist and daily admission counters survive restarts and
  scale-to-zero (decision #73, section "Firestore stores" below). One instance stays the cap.
- **Cold start.** An idle service has no instance. The first request waits for boot: Chromium
  launch plus the boot self-test, about 7–10 s. The app's 4 s `/health` probe can miss it once and
  report offline until its next probe.
- **Chromium sometimes crashes at launch.** One boot in ten died with a SIGSEGV in
  `chrome-headless-shell` before the self-test (measured 2026-10-07, 10 deploys; root cause open,
  #139). Boot and every relaunch try a failed launch up to 3 times, 500 ms apart, with identical
  options (sandbox on; a retry never weakens them), so a crash costs about a second, not an
  instance. Each failed attempt logs `browser launch failed` (`scope: browser`, `attempt`, and the
  exit `signal` or the error's first line). After the third, boot exits 1 as before (`boot failed`,
  `reason: "browser_launch"`). Before the first attempt boot logs `boot host` (`cpuModel`, `pku`,
  `ospke`, `kernel`), the evidence #139 collects.
- **Request-based billing.** The server deploys with `--cpu-throttling`: CPU is allocated, and
  billed, only while a request is in flight, so an instance the 5-minute uptime check keeps warm
  costs nothing idle. The smoke fails when the serving template sets
  `run.googleapis.com/cpu-throttling: "false"`.
- **Instance bounds.** The server deploys with `--min-instances 0 --max-instances 1`
  (fixed constants in `deploy/lib.sh`, not operator values). The smoke fails when the
  serving revision keeps an instance warm (`autoscaling.knative.dev/minScale`, or a service-level
  `run.googleapis.com/minScale`, above 0) or its `autoscaling.knative.dev/maxScale` is anything but 1,
  so a console edit that would bill idle or extra instances shows on the next smoke. The pages
  service deploys with at most one instance too (one serves 80 requests at once); no smoke checks that.
  Raising the server's maximum brings admission contention back ("Admission load test").
- **Caps are the VM's.** The generation and synthetic-run caps (3 / 2, "Capacity profiles" below)
  were measured on the VM and are carried over unmeasured. Measuring them needs a real gen2 instance
  under replay load, which needs the owner's cost approval (#134).
- **No host egress firewall.** `deploy/vm/whim-egress.sh` has no Cloud Run equivalent. The
  synthetic run's egress lock is in-process (proxy and resolver rules, verified by the boot
  self-test) and still holds. The server process itself can reach the metadata server, which
  hands it a `whim-run` token. That token can read only the OpenRouter key the process already has.
- **Drain.** Cloud Run gives a stopping instance 10 s and only stops idle ones, so
  `WHIM_DRAIN_TIMEOUT_MS` is 8000.
- **Logs** land in Cloud Logging under `run.googleapis.com/stdout` of the `whim-server` revision.
  The saved queries and alerts under Operating filter on it. `deploy/smoke.sh` checks VM specifics
  (static IP, the container, the metadata block) and stays VM-only; Cloud Run has its own smoke
  (below).
- **Admin commands** (`whim-admin`, `whim-waitlist`) have no shell to run in. They run from your
  laptop against Firestore instead (below).

### Smoke and alerts

Every mode of `deploy/cloudrun/deploy.sh` ends with `deploy/cloudrun/smoke.sh`: the full smoke with
`--commit` after a plain or `--tag` deploy, `--pages-only` after `--site-only`. When the smoke fails,
the deploy exits 1 and prints the rollback command (`deploy/cloudrun/deploy.sh --tag <sha>`, the
commit of the revision it replaced, and the previous `whim-site` image after a site deploy).
Standalone:

```sh
deploy/cloudrun/smoke.sh                  # every check, then one live POST /v1/clarify
deploy/cloudrun/smoke.sh --commit <sha>   # the same; /health and the serving revision must be that commit
deploy/cloudrun/smoke.sh --no-live        # every check but the live clarify: writes nothing
deploy/cloudrun/smoke.sh --pages-only     # pages and association files only
```

It needs no VM value. In order, it checks both domain mappings (route, `Ready`, an `A` record); the
serving revision (latest ready, 100 % of traffic, the commit's image, request-based billing, 0-1 instances);
`/health`, the device gate `400`, the update gate `426`, `/healthz/sse` frame spacing and the beta
signup trap (`303`, stores nothing); the `whim-purge` job and its hourly schedule; the live clarify;
then the pages and association files. Failures print `FAIL  …` lines; domain problems stop it
before any HTTPS request.

**The one production write.** The live clarify sends the prompt `smoke: a checklist with one item`
from device id `5e0ce000-0000-4000-8000-00000000c1a1` and requires a `200`. It writes one `clarify`
ledger row and one usage document under that id, so leave that id out when reading
`whim-admin usage`. A `--tag` rollback runs it too: a rollback is when a working path matters most.
The `426` probe carries the all-zero device id, which the update gate refuses before admission, so
`--no-live` writes nothing.

**Alerts.** A plain Firestore deploy needs `WHIM_ALERT_EMAIL` (it refuses before any gcloud call
without it) and, after the purge job, applies all of `deploy/monitoring/`: the alert email channel,
the uptime check, the log metric and every `policy-*.json`, each created when missing, updated when
its fingerprint differs, and otherwise left alone. `--tag`, `--site-only` and
`WHIM_STORE_BACKEND=sqlite` apply none. The filters and what each alert means are under Operating →
Alerts.

### Firestore stores

The server's stores live in the project's Firestore database `(default)` (Native mode, Montreal,
free tier, delete protection on). `WHIM_FIRESTORE_DATABASE` names another database; production
leaves it unset. Before each server deploy, `deploy/cloudrun/deploy.sh` lists the database's
composite indexes and creates each one in `deploy/firestore/indexes.json` that is missing, waiting
for it to build. Only a `READY` index counts as present. One still `CREATING` (another deploy's, or
one an interrupted deploy left) is waited for, up to 20 minutes; one in any other state
(`NEEDS_REPAIR`) stops the deploy, naming it. It never changes or deletes an existing index. An index the stores need but the
file lacks fails only in production, so a new store query needs its entry in that file
(`server/test/firestore-index-coverage.ts` checks the queries the conformance suite sends).

**Operator commands from a laptop.** No HTTP route reads these records; the database's IAM is the
access control. Log in once as the project owner, then run the same commands as on the VM through
the dev runners:

```sh
gcloud auth application-default login            # as the project owner
export WHIM_STORE_BACKEND=firestore GOOGLE_CLOUD_PROJECT=anycognition-whim
export WHIM_WAITLIST_FINGERPRINT_KEY="$(gcloud secrets versions access latest --secret whim-waitlist-fingerprint-key)"
node server/admin.mjs reports list --since 7
node server/admin.mjs usage --days 1
node server/waitlist.mjs export --platform android > android.csv
node server/waitlist.mjs remove someone@example.com
```

Output is the same as against SQLite (CSV columns, report fields, usage tables). These commands
write to production: `reports purge` and `remove` delete for real.

**The waitlist fingerprint key.** A removed address is kept only as an HMAC-SHA-256 fingerprint
under this key (Operating → Beta waitlist), so database access alone can't confirm a guessed
address. Every process on the Firestore backend refuses to load without it (at least 32
characters), whatever `NODE_ENV` says: the server, the `whim-purge` job and the laptop commands
above, hence the `export` line. Create the secret once, **before the first deploy of code that
reads it**; until then that deploy's revision and the purge job fail closed, by design:

```sh
gcloud secrets create whim-waitlist-fingerprint-key --replication-policy automatic --project anycognition-whim
openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add whim-waitlist-fingerprint-key --data-file=- --project anycognition-whim
gcloud secrets add-iam-policy-binding whim-waitlist-fingerprint-key --project anycognition-whim \
  --member "serviceAccount:whim-run@anycognition-whim.iam.gserviceaccount.com" --role roles/secretmanager.secretAccessor
```

The value is piped, never echoed, saved or logged, and no script adds a version.
`WHIM_WAITLIST_FINGERPRINT_SECRET` names another secret (default `whim-waitlist-fingerprint-key`).
A new version orphans every kept fingerprint (they stop blocking and expire at 730 days), so don't
rotate it without a reason.

**Importing a SQLite data directory.** `whim-admin import-sqlite` copies every waitlist row, report,
lifetime usage counter and ledger request from a directory holding `usage.db`, `reports.db` and
`waitlist.db`, keeping ids and timestamps, and rebuilds the admission counters for the ledger days
inside retention. It never overwrites a document: a missing one is created, one already equal to
the SQLite row counts as imported, and one that differs is kept as found and left alone. The one
exception is a waitlist row, whose `createdAt` becomes the earlier of the two. A device with a live
`usage` document keeps its live totals; the SQLite lifetime totals are not added in, because
summing would double-count on every rerun. It prints six lines, and a rerun prints the same six:

```
waitlist: N imported, M kept as found
waitlist fingerprints: N imported, M kept as found
reports: N imported, M kept as found
usage: N imported, M kept as found
requests: N imported, M kept as found
admission counters: N set for D ledger day(s) inside retention
```

It refuses a `usage.db` that predates the `last_credited_day` column (the column is missing, or a
row holds NULL) before it opens Firestore. Start the server once on that directory with
`WHIM_STORE_BACKEND=sqlite` to migrate it, then import. A `waitlist.db` from before the opt-in
model imports in the opt-in model (no news consent; a ticked opt-out becomes a withdrawal). Its
fingerprints block signups only when `WHIM_WAITLIST_FINGERPRINT_KEY` is the key the SQLite server used.

Run the import **before** the first Firestore deploy. It needs only Firestore and your
Application Default Credentials, not the new server, so no live traffic overlaps it and nothing
lands as kept as found:

```sh
node server/admin.mjs import-sqlite --data-dir <extracted-backup-dir>   # with the three exports above
```

Then check the counts: `node server/waitlist.mjs export | tail -n +2 | wc -l` and
`node server/admin.mjs reports list` with the same three variables set.

**Retention purges.** The keep periods are reports 90 days (`WHIM_REPORT_RETENTION_DAYS`), ledger
90 days (`WHIM_LEDGER_RETENTION_DAYS`), lifetime usage 365 days idle (`WHIM_USAGE_IDLE_DAYS`),
waitlist 730 days after the last signup and a removal fingerprint 730 days after the removal. The server purges at boot and hourly while it runs, but a
scaled-to-zero service has no instance most of the time, and its CPU is throttled between
requests. So every Firestore deploy also creates or updates the Cloud Run Job `whim-purge` (the
server's image, environment and secrets, as `whim-run`, 1 vCPU / 512 MiB, one retry) and the Cloud
Scheduler job `whim-purge-hourly` in `WHIM_RUN_REGION`, which runs it at the top of every hour (UTC)
through `run.googleapis.com/v2/.../jobs/whim-purge:run` with a `whim-run` OAuth token. The job runs
`node server/whim-admin.mjs purge`: the same four purges at the same cut-offs, one line per store
(`reports: N purged`, `ledger: …`, `usage: …`, `waitlist: N purged (rows R, fingerprints F)`), exit 1 when any failed. A record
can outlive its keep period by up to an hour (up to a UTC day plus an hour for the ledger and idle
usage, which are cut on whole UTC days), as with the in-process hourly purge. Both fit inside
the free tiers (3 Scheduler jobs per billing account; seconds of CPU per run).

**Credit markers.** Each credit to a device's lifetime totals runs in a transaction that also
creates `creditMarks/{random id}` holding only `{ utcDay }`, so a commit the SDK retries after a lost
reply counts once (#145). Markers hold no device id. The ledger purge (in-process and `whim-purge`)
deletes markers older than the previous UTC day, whatever the ledger's keep period; its `ledger: N
purged` line does not count them.

A `--tag` deploy (a rollback or a config change) keeps the job on the image it has, since an older
image may predate `whim-admin purge` and every hourly run would fail, but runs `gcloud run jobs
update whim-purge --env-vars-file … --set-secrets …` with the server's environment, so a keep
period changed with `--tag` reaches the job too. Its schedule and alert are left alone. When no
`whim-purge` job exists, a `--tag` deploy creates none, prints `WARNING: no Cloud Run job
whim-purge exists, so retention is NOT enforced`, and still succeeds: run a plain deploy to create
the job. Only gcloud's NOT_FOUND answer counts as no job; any other failure to look it up (a
permission or network error) stops the deploy after the server, naming the error. The next plain
deploy points the job at the new image.

**Purge failure alert.** Cloud Run records a job's plain text output at `DEFAULT` severity, so a
failing `whim-admin purge` also prints one structured line to stdout,
`{"severity":"ERROR","message":"purge failed","detail":"<what failed>"}`, which Cloud Logging
records at `ERROR`. It prints it after the per-store lines when any purge or the closing of the
stores failed (`detail` names each failed store and why, then `close: <why>`), after the usage line
when `purge` is given arguments, and alone when the command fails before the purges (bad
configuration, stores that cannot open; the stack goes to stderr). Either way it exits 1.
The alert policy "Whim: purge job failed" (`deploy/monitoring/policy-purge-failed.json`) emails the
"Whim alerts" channel, at most once an hour, on that line (`resource.type="cloud_run_job"
resource.labels.job_name="whim-purge" severity>=ERROR`). Every plain Firestore deploy applies it
with the rest of `deploy/monitoring/` ("Smoke and alerts" above), so an edit to the file lands with
the next plain deploy.

```sh
gcloud run jobs executions list --job whim-purge --region us-east4 --limit 5   # recent runs
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="whim-purge"' --limit 20 --freshness 1d
gcloud run jobs execute whim-purge --region us-east4 --wait                    # run it now
node server/admin.mjs purge                                                    # or from the laptop, with the three exports above
```

**Rolling back to SQLite.** `WHIM_STORE_BACKEND=sqlite deploy/cloudrun/deploy.sh --tag <sha>`
deploys the server with its stores under `/tmp/whim-data` again: everything lasts only as long as
the instance, the daily ceilings reset with it, and the OpenRouter key's provider-side credit
limit is the only spend bound that survives a restart. The deploy makes no Firestore, Scheduler or
Monitoring call, so the data there stays as it was, and the purge job, if one exists, keeps purging it
hourly; the next plain deploy goes back to it.

**Deletion.** SQLite's `secure_delete` overwrote purged pages. Firestore has no equivalent: a
deleted document leaves Google's storage on Google's standard deletion timeline, and with PITR off
old versions are kept for 1 hour.

**Admission load test.** `deploy/loadtest/firestore-admission.sh` bursts concurrent `admit` calls,
each from its own device, at one day's global counter, and prints a JSON report per burst: admitted
against expected, `exhausted` (ran out of the 25 transaction attempts), p50/p99 latency and a
histogram of attempts. It never contacts a deployed server and never runs in a gate.

```sh
deploy/loadtest/firestore-admission.sh [--bursts 10,25,50,100] [--profile generate|unary|both] [--limit N] [--json FILE]
deploy/loadtest/firestore-admission.sh --database whim-loadtest-<suffix> --confirm-spend [--max-ops N] [same options]
```

The default runs on the Firestore emulator, at no cost. The emulator has no per-document write-rate
limit, so it proves correctness and attempt counts only. `--database` runs on real Firestore with
your Application Default Credentials: it refuses `(default)`, the deployed database and any name
without the `whim-loadtest-` prefix before any gcloud call, caps the operations it sends (`--max-ops`,
default 5,000, at most 50,000 ≈ $0.09) and prints that cap's cost, then needs `--confirm-spend`. It
creates the database in `WHIM_GCP_REGION`, deletes it on exit (failure and interrupt included), then
lists databases and fails if any `whim-loadtest-*` remains. Healthy: `admitted` equals
`expectedAdmitted`, `exhausted` is 0 and the histogram sits at low attempt counts. A histogram that
shifts right with the burst, `attempts.max` near 25 or any `exhausted` is contention users would see
as errors.

Measured on real Firestore 2026-10-09 (`whim-loadtest-20261009a`, 9,774 operations, about $0.02):
admission was exact in every burst, but the clarify/rewrite shared ceiling contended, at p50 28 s
and p99 40 s for a 100-admission burst. Since then a server process takes its own admissions one at a
time (#154), so on one instance each commits on its first attempt; that has not been measured on real
Firestore. The transaction still decides, so a second instance would stay exact and bring the
contention back: shard the counter before raising `--max-instances`.

### Domains

Each hostname is a Cloud Run domain mapping (`gcloud beta run domain-mappings … --region us-east4`; a
mapping can't be created in `northamerica-northeast1`), API host to
`whim-server` and pages host to `whim-site`. Google issues and renews the certificates. A mapping
needs `anycognition.ca` verified in Search Console for the deploying account (a DNS TXT record on
the apex). At GoDaddy:

| Host | Type | Value |
|---|---|---|
| `@` | TXT | the `google-site-verification=…` value Search Console shows |
| `api.whim` | CNAME | `ghs.googlehosted.com.` |
| `whim` | A ×4 | `216.239.32.21`, `216.239.34.21`, `216.239.36.21`, `216.239.38.21` |

`whim` keeps its Zoho MX and SPF TXT records. A CNAME can't share a name with them, which is why
that host uses A records to Google's front end. Google's front end answers its own 404 for exactly
`GET /healthz` on a Cloud Run custom domain (issue #140), so the health check is `/health`, which
reaches the server. The server still serves `/healthz` with the identical body, for app builds
shipped before `/health` existed and for the container-local checks that don't pass through Google
(`deploy/compose.yaml`, the load test). Never point an operator check at `/healthz` on the Cloud Run
domain.

## 1. One-time provisioning (orchestrator, `gcloud` auth as the project owner)

```sh
deploy/provision.sh                    # VM on the standard profile
deploy/provision.sh --profile event    # or straight onto the event machine type
```

Idempotent: creates the Artifact Registry repo, a minimal service account, the VM with its
persistent disk and its daily snapshot schedule, firewall rules (80, 443/tcp+udp, IAP-only SSH),
the **empty** Secret Manager secret `whim-openrouter-api-key`, the private source-map bucket
`gs://<WHIM_GCP_PROJECT>-sourcemaps`, the alerts in `deploy/monitoring/` and the billing budget (see
Operating → Alerts). It adopts the reserved static IP whose value is `WHIM_STATIC_IP` and fails if
none exists — it never creates one, because a wrong address would move DNS. It never adds a secret
version; see "OpenRouter key" below. It needs `WHIM_ALERT_EMAIL`, `WHIM_BILLING_ACCOUNT` and
`WHIM_MONTHLY_BUDGET` in the values file, and gcloud's `beta` component for the notification
channel and the billing account's currency (`gcloud components install beta`).

Each alert resource is found by display name (the log metric by name) and carries a fingerprint of
its rendered definition, so a rerun creates what is missing, updates what changed and prints
`unchanged` for the rest; a second run with the same values changes nothing. Two resources sharing
one display name make it stop rather than guess: delete the extra one in the console. The uptime
check's host can't be edited in place, so after a host change it stops and names the check to
delete.

Then bootstrap the VM itself:

```sh
gcloud compute scp --tunnel-through-iap --recurse deploy/vm whim-vm:/tmp/whim-vm
gcloud compute ssh whim-vm --tunnel-through-iap \
  --command 'sudo bash /tmp/whim-vm/bootstrap.sh --region northamerica-northeast1'
```

`bootstrap.sh` installs Docker + the compose plugin and the Ops Agent with its log-shipping config
(see Operating → Logs), formats and mounts the data disk at
`/mnt/disks/whim-data`, creates the owned data directories, asserts unprivileged user namespaces
work (Chromium's sandbox needs them), and installs the egress firewall and the daily log age cap
("Log retention on the VM" below). Safe to rerun.

### Persistent-disk snapshots

The disk holds the usage ledger, reports, the beta waitlist and the published site — the only durable state.
`provision.sh` creates the snapshot schedule `whim-data-daily` (daily at 07:00 UTC, each snapshot
kept 14 days) and attaches it to `whim-data`. A resource policy can't be edited, so if one by that
name keeps a different number of days it stops: detach and delete that policy, then rerun.

Restoring the disk from a snapshot (the server is down from step 2 to step 6):

```sh
gcloud compute snapshots list --filter='sourceDisk~/whim-data$' --sort-by=~creationTimestamp   # pick SNAPSHOT
gcloud compute instances stop whim-vm --zone "$WHIM_GCP_ZONE"
gcloud compute snapshots create whim-data-before-restore --source-disk whim-data \
  --source-disk-zone "$WHIM_GCP_ZONE"                                # keeps today's state, just in case
gcloud compute instances detach-disk whim-vm --disk whim-data --zone "$WHIM_GCP_ZONE"
gcloud compute disks delete whim-data --zone "$WHIM_GCP_ZONE"
gcloud compute disks create whim-data --zone "$WHIM_GCP_ZONE" --type pd-balanced --source-snapshot SNAPSHOT
gcloud compute instances attach-disk whim-vm --disk whim-data --device-name whim-data --zone "$WHIM_GCP_ZONE"
gcloud compute instances start whim-vm --zone "$WHIM_GCP_ZONE"
deploy/provision.sh    # reattaches the snapshot schedule to the new disk
deploy/smoke.sh
```

The restored filesystem keeps its UUID, so the VM's `/etc/fstab` line mounts it unchanged and the
containers come back on boot (`restart: unless-stopped`). Delete `whim-data-before-restore` once
the restore is confirmed.

## DNS

At GoDaddy, two `A` records, no `AAAA`:

| Host | Value |
|---|---|
| `whim` | `34.118.191.193` |
| `api.whim` | `34.118.191.193` |

Saving a record change needs GoDaddy's SMS 2FA. `deploy/smoke.sh` resolves both hostnames before
making any HTTPS request and fails, naming the record, unless each `A` set is exactly
`WHIM_STATIC_IP` with no `AAAA` — a DNS slip then reads as a DNS error, not a certificate failure
two steps later.

## OpenRouter key

The OWNER creates the production key in OpenRouter with a provider-side credit limit, then adds it
as a new version of Secret Manager secret `whim-openrouter-api-key`. No script here creates, rotates
or reads that key into OpenRouter — `provision.sh` only creates the secret container, empty.

The key's limit is the backstop behind the server's own daily limits ("Daily limits and a launch
day" below), so set it a little above what they allow in a day and have it **reset daily**: a limit
that never resets only bounds the total. The server reads what is left of it and refuses new work
under `WHIM_MIN_CREDIT_USD`. It also reads the account's balance with the same key
(`GET /api/v1/credits`), because a key can have limit left on an account that is empty: under
`WHIM_MIN_BALANCE_USD` it refuses new work, and under `WHIM_LOW_BALANCE_ALERT_USD` it emails you.
Keep OpenRouter's auto top-up off, or the balance bounds nothing.

Before the secret has an enabled version, `deploy/deploy.sh` (without `--site-only`) exits non-zero
naming the secret and this section, and builds, uploads or restarts nothing.

## Operator values file

`~/.config/whim/deploy.env` (outside the repo; names only in `deploy/operator.env.example`):

| Variable | Required | Notes |
|---|---|---|
| `WHIM_SUPPORT_EMAIL` | yes | rendered on the privacy and support pages |
| `WHIM_ENGINEER_MODEL`, `WHIM_REWRITE_MODEL` | yes | the model pair the server runs with (not rendered on the pages) |
| `WHIM_CLARIFY_MODEL`, `WHIM_SUMMARY_MODEL`, `WHIM_PLAN_MODEL`, `WHIM_REPAIR_MODEL` | no | optional per-role model overrides; see the roster table below |
| `WHIM_CLARIFY_REASONING`, `WHIM_REWRITE_REASONING`, `WHIM_SUMMARY_REASONING`, `WHIM_PLAN_REASONING`, `WHIM_ENGINEER_REASONING`, `WHIM_REPAIR_REASONING` | no | per-role reasoning setting: `off`, `on`, `low`, `medium`, `high` or `default` |
| `WHIM_PROVIDER_SORT` | no | OpenRouter provider order: `price`, `throughput` or `latency` |
| `WHIM_PROVIDER_QUANTIZATIONS` | no | the quantizations OpenRouter may route to, comma-separated from `int4`, `int8`, `fp4`, `fp6`, `fp8`, `fp16`, `bf16`, `fp32`, `unknown`; unset sends no preference. Set it only after a flowbench comparison |
| `WHIM_MAX_PRICE_SHORT`, `WHIM_MAX_PRICE_CODE` | no | the most a provider may charge, as `<input>/<output>` in USD per million tokens, for the short calls (unset is `0.10/0.30`) and for writing and repairing code (unset is `0.30/1.00`); `off` sends no cap. See "Price caps" |
| `WHIM_FIRST_OUTPUT_SHORT_MS`, `WHIM_OUTPUT_GAP_SHORT_MS`, `WHIM_FIRST_OUTPUT_CODE_MS`, `WHIM_OUTPUT_GAP_CODE_MS` | no | how long a provider may send nothing before its first output, and between two pieces of it, on the short calls (unset is `15000` for both) and on writing and repairing code (unset is `45000` for both). See "Silent providers" |
| `WHIM_QUEUE_MAX` | no | how many generations may wait in line for a slot; unset is `50`. `0` turns the line off: a generation that finds every slot busy is refused `server_busy` at once, as before the line (see "Rolling back and rotating the key") |
| `WHIM_QUEUE_MAX_WAIT_MS` | no | how long a generation may wait in line before its stream ends in a `failure` saying Whim is busy; unset is `180000` |
| `WHIM_PROVIDER_BREAKER_FAILURES` | no | consecutive upstream model failures (a 5xx, a rate limit, a network error or a timeout) that open the provider breaker; unset is `4`. `0` turns the breaker off, the lever if it ever opens wrongly (see Operating → Alerts) |
| `WHIM_PROVIDER_BREAKER_WINDOW_MS`, `WHIM_PROVIDER_BREAKER_COOLDOWN_MS` | no | how close together those failures must fall (unset is `180000`) and how long an open breaker refuses before the next admission probes the provider (unset is `60000`) |
| `WHIM_MIN_BUILD_IOS`, `WHIM_MIN_BUILD_ANDROID` | no | the oldest build each platform may use the AI features with; unset is `0` (off). See "Minimum supported build" |
| `WHIM_USAGE_IDLE_DAYS` | no | days a phone ID's lifetime usage totals are kept after its last request; unset is `365`, and the server refuses a value above the usage-records maximum the disclosure manifest publishes |
| `WHIM_BETA_LIMIT_PER_CLIENT_HOUR`, `WHIM_BETA_LIMIT_PER_DAY` | no | the `/beta` signup limits: signups one client address may make per hour (unset is `10`) and signups the whole list takes per day (unset is `2000`). See Operating → Beta waitlist |
| `WHIM_POLICY_ATTEMPT_TIMEOUT_MS` | no | the bound on one content-policy classifier call; unset is `4500`, allowed `500` up to `WHIM_POLICY_TIMEOUT_MS` (`10000`, the whole check's unchanged deadline). A call that ends without a verdict (its own timeout, a provider error, unreadable output) gets one more attempt when at least 1 s of the deadline is left; a verdict or an auth error is never retried, and no verdict still fails closed (`503 policy_unavailable`). The `content policy check` log line carries `attempts` |
| `WHIM_LIMIT_GENERATIONS_PER_DEVICE_DAY`, `WHIM_LIMIT_GENERATIONS_PER_DAY`, `WHIM_LIMIT_CLARIFY_PER_DEVICE_DAY`, `WHIM_LIMIT_REWRITE_PER_DEVICE_DAY`, `WHIM_LIMIT_UNARY_PER_DAY`, `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY`, `WHIM_LIMIT_POLICY_CHECKS_PER_DAY` | no | the daily limits; defaults and how to raise them in "Daily limits and a launch day" |
| `WHIM_MIN_CREDIT_USD`, `WHIM_MIN_BALANCE_USD`, `WHIM_LOW_BALANCE_ALERT_USD` | no | what the OpenRouter key's own limit (unset is `0.5`) and the account (unset is `1`) may fall to before new work is refused as out of budget, and the account balance that sends the "credit running low" email (unset is `5`) |
| `WHIM_WAITLIST_FINGERPRINT_SECRET` | no | the Secret Manager secret `deploy/cloudrun/deploy.sh` mounts as `WHIM_WAITLIST_FINGERPRINT_KEY`; unset is `whim-waitlist-fingerprint-key` (Cloud Run → Firestore stores) |
| `WHIM_APP_STORE_URL`, `WHIM_PLAY_STORE_URL` | no | the app-link fallback page's store-links block, dropped when both are unset |
| `WHIM_ALERT_EMAIL` | for `provision.sh` and a plain `deploy/cloudrun/deploy.sh` | where every alert and the budget email go (Operating → Alerts) |
| `WHIM_BILLING_ACCOUNT` | for `provision.sh` | the billing account id (`XXXXXX-XXXXXX-XXXXXX`) the spend budget is created on |
| `WHIM_MONTHLY_BUDGET` | for `provision.sh` | the budget's monthly amount in whole units of the billing account's currency (Cloud Billing refuses any other; `provision.sh` reads it from the account, and stops if it can't); it emails at 50, 90 and 100 % |

Loaded after the committed `deploy/defaults.env` and before the process environment (later wins).

## Model roster, reasoning and provider routing (design D1–D3)

Six roles, each with its own model and reasoning setting (`server/src/generation/model.ts`'s
`modelRosterFromEnv`):

| role (call sites) | model var (fallback) | reasoning var (default) |
|---|---|---|
| clarify | `WHIM_CLARIFY_MODEL` (→ `WHIM_REWRITE_MODEL`) | `WHIM_CLARIFY_REASONING` (`off`) |
| rewrite | `WHIM_REWRITE_MODEL` (required) | `WHIM_REWRITE_REASONING` (`off`) |
| summary | `WHIM_SUMMARY_MODEL` (→ `WHIM_REWRITE_MODEL`) | `WHIM_SUMMARY_REASONING` (`off`) |
| plan | `WHIM_PLAN_MODEL` (→ `WHIM_ENGINEER_MODEL`) | `WHIM_PLAN_REASONING` (`on`) |
| engineer (generate) | `WHIM_ENGINEER_MODEL` (required) | `WHIM_ENGINEER_REASONING` (`on`) |
| repair | `WHIM_REPAIR_MODEL` (→ `WHIM_ENGINEER_MODEL`) | `WHIM_REPAIR_REASONING` (→ engineer's effective setting) |
| content-policy classifier | the rewrite role's model (no variable of its own) | always `off` |

Each role's reasoning variable takes one of `off`, `on`, `low`, `medium`, `high`, `default`; an
empty or unset model-override variable falls back as the table shows. `default` restores the exact
pre-D1 wire behavior for that role (no `reasoning` field sent, the provider's own default). An
invalid reasoning value fails server boot, naming the variable and the allowed values.

**The rewrite-side model MUST accept `reasoning: { enabled: false }`** — every content-policy
classifier call rides on it (spec content-policy "adds no new model role or model id"), and a model
that rejects the field fails every classifier call closed (`503 policy_unavailable`), which fails
every clarify, rewrite and generate request behind it. Measured refusers (`400 Reasoning is
mandatory for this endpoint and cannot be disabled`): `z-ai/glm-5.3-flash`, `stepfun/step-3.5-flash`.
Rule out a candidate `WHIM_REWRITE_MODEL` against this before deploying it.

`WHIM_PROVIDER_SORT` (optional) is `price`, `throughput`, or `latency`; when set, every request
asks OpenRouter to route by it, except a call resent without its price cap, which usually asks for the
cheapest ("Price caps", "Silent providers"). Unset (default) sends no provider preference.

`WHIM_PROVIDER_QUANTIZATIONS` (optional) limits every request to providers serving one of the
listed quantizations (`provider.quantizations`). Entries are trimmed and empty ones dropped; a name
outside the list above fails server boot, naming the variable. Unset or empty leaves the `provider`
object exactly as it was without it.

### Price caps

OpenRouter counts dearer "priority" endpoints as ordinary providers of an open model, and
`WHIM_PROVIDER_SORT=throughput` prefers them, so without a cap the same model costs anything from
$0.10 to $3.65 per million output tokens. Two caps go out as `provider.max_price`:

- `WHIM_MAX_PRICE_SHORT` (`0.10/0.30`) for the safety check, clarify, rewrite, internal plan
  and summary. They are short, so a slower provider costs a fraction of a second.
- `WHIM_MAX_PRICE_CODE` (`0.30/1.00`) for the draft and repairs. It leaves the fast endpoints up to
  $1.00 and drops the $2.30 to $3.65 ones. A lower cap would save more, but a draft is ~20,000
  tokens long and the cheap providers take about 100 s over it instead of about 27 s.

**A refusal under a cap doesn't fail the request.** When no provider fits (OpenRouter answers `404`, or `503`), or those
that fit are busy or failing (`429`, `5xx`), the server sends the call once more without the cap and
with `sort: price`, so it goes to the cheapest provider there is, and logs `price cap dropped`
(`role`, `model`, `priceClass`, `errorKind`, `status`). A second attempt at a failed call and the
breaker's probe have no cap at all. Silence is covered too ("Silent providers"). Nothing emails about a
dropped cap. To see whether it happens:

```sh
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="whim-server" AND jsonPayload.msg="price cap dropped"' --limit 20 --freshness 7d
```

A steady trickle of `404`s means prices moved or a model changed: the caps were set for
`deepseek/deepseek-v4.1-flash-1214`, so look at its providers' prices again and reset both when you
change a model.

### Silent providers

A provider can accept a call and then send nothing. The server gives up on it when its first output
takes longer than `WHIM_FIRST_OUTPUT_SHORT_MS` (15 s) on a short call or `WHIM_FIRST_OUTPUT_CODE_MS`
(45 s) on a draft or repair. Thinking counts as output; keep-alive comments and empty frames don't. A
call under a price cap is then sent once more without it, a short one in the operator's own order and a
code one cheapest first, and logs `price cap dropped` with `errorKind: "timeout"`. A call with no cap
left fails as a timeout: it counts towards the breaker, and a build sends that turn once more. A question
or plan that nobody answers says so after 30 s, inside its 60 s limit.

After the first output, a gap longer than `WHIM_OUTPUT_GAP_SHORT_MS` (15 s) or `WHIM_OUTPUT_GAP_CODE_MS`
(45 s) ends the call as a dropped stream.

The slowest first output in 134 calls measured by 2026-12-22 took 1.7 s on a short call and 1.1 s on a
code one, mostly on fast providers. `ttftMs` on the `model call` lines shows today's, the time spent on a
silent first try included. Raise the limits before using a model that hides its thinking: it looks silent
until it starts to write.

### Output limits

Every model call states a `max_tokens` (`CALL_LIMITS` in `server/src/generation/model.ts`, thinking
included): draft 64,000, repair 24,000, internal plan 8,000, rewrite 2,000 plus 1.5 for every byte
of the request (at most 32,000), clarify 2,000, summary 800, safety check 48. An answer that runs
into it is a failed call (`errorKind: "output_limit"` on its `model call` line), never a short
answer: a draft or repair ends the run with "This turned out
too big to make in one go. Try asking for something simpler." and the ledger code `output_limit`;
a plan and a rewrite are asked for once more first; a summary is left out. The repair limit assumes
`WHIM_REPAIR_REASONING=off`: raise it before you turn thinking on for repairs.

## First deploy

```sh
deploy/deploy.sh --site-only   # once DNS resolves — publishes the pages, builds/reads no image or secret
deploy/deploy.sh               # once the OpenRouter secret has a version — the full deploy
```

`--site-only` publishes the homepage `/`, `/privacy`, `/privacy/v1`, `/terms`, `/fr/privacy`, `/fr/terms`, `/support`,
`/a/*`, the beta pages `/beta`, `/beta/thanks` and `/beta/retry`, `/robots.txt`, `/sitemap.xml`, `/favicon.ico` and
the pictures under `/assets/*`, uploads the Caddyfile and reloads Caddy; it never touches the server container. The `/beta` form posts to
`https://<WHIM_API_HOST>/beta/signup`, which the full deploy's server answers; the server redirects
back to `WHIM_WEB_ORIGIN`, which the deploy writes into `config.env` as `https://<WHIM_WEB_HOST>`.
Both deploys refuse before anything is uploaded when a legal page fails its check: an empty required
value in `deploy/site/legal-identity.json`, a `{{…}}` left unresolved, a draft marker such as `[B9]`,
or a retention row that disagrees with the disclosure manifest (`server/src/site/legal-pages.ts`).
They also refuse when the `/beta` consent wording (its `data-notice` elements) isn't the notice
`server/src/waitlist/notices.ts` registers as current: register the new wording there first. The
full deploy builds the image via Cloud Build (unless `--tag` names one that already exists), uploads
compose/seccomp/config, writes the secret into `/etc/whim/server.env`, recreates `whim-server`, and
runs smoke.

## Verifying (smoke)

`deploy/smoke.sh` runs at the end of every deploy; run it standalone any time:

```sh
deploy/smoke.sh               # full: DNS, API, server container, pages, association files
deploy/smoke.sh --pages-only  # DNS + pages only
```

What each check means:

- **DNS** — both hostnames resolve to `WHIM_STATIC_IP` only, no `AAAA`.
- **`/health`** — `200` with a JSON body holding `"ok":true`, `"service":"whim-server"`, the
  `"commit"` the image was built from and `"minBuild":{"ios":0,"android":0}`, with the two minimums
  your values file sets in place of the zeros: the boot self-test (a real generation through the
  sandbox) passed, this isn't a stray load-test container (its `/health` would name
  `whim-server-loadtest`), and the minimum builds you deployed are the ones the server enforces.
  `commit` is baked into the image by Cloud Build (`WHIM_COMMIT`, from the same SHA that tags it);
  standalone, smoke accepts any full 40-character SHA and fails on `"unknown"` (an image the
  release pipeline didn't build). `deploy.sh` runs `deploy/smoke.sh --commit <sha>` with the SHA it
  rolled out, so a container still serving the previous image fails, naming both SHAs. A server
  without `minBuild` passes the minimum-build check with one `WARN` line when both minimums are `0`,
  and fails it when either is raised, since that server cannot enforce it.
- **`/v1/generate` without a device header → `400`** — the identity gate is live.
- **`/healthz/sse` frame spacing** — the proxy isn't buffering the stream.
- **metadata-server fetch blocked from inside the container** — the synthetic run's egress lock is
  still on in production, not just in dev.
- **no `react-native` under the image's `node_modules`** — the production tree never carries the
  device bundle.
- **`/`, `/privacy`, `/privacy/v1`, `/terms`, `/fr/privacy`, `/fr/terms`, `/support`, `/a/x`, `/beta`, `/beta/thanks`,
  `/beta/retry` → `200` html, `/robots.txt`, `/sitemap.xml`, `/favicon.ico`, `/assets/share.png` → `200` with their own
  type, `/nope` → `404`, none redirected** — the pages
  host serves flat files with no directory-index redirect (a redirect would break the association
  files below).
- **each `.well-known` path** — `200` + `application/json` + no redirect + bytes equal to the
  published file, or `404` when the site shipped none (see the go-live order next).

## Changing the pages

The sources are in `deploy/site/`. Each page but the legal ones is assembled from `deploy/site/partials/` (head tags,
styles, header, footer, the two "Get it on…" buttons) through `<!--INCLUDE:name.html-->` markers
(`/*INCLUDE:name.css*/` inside a style element); the legal pages stay
self-contained, but for the Korean section both privacy policies carry. The CSP allows no script and no stylesheet file, so styles go inline. A new page needs an entry in
`DEPLOY_VALUE_PAGES` (`server/src/site/build.ts`), a route in **both** `deploy/Caddyfile` and
`deploy/cloudrun/Caddyfile` (production runs the second), a line in `whim_smoke_pages` (`deploy/lib.sh`) and, if people
should find it, in `sitemap.xml`; `npm run server:test -- --only deploy-config,site-pages,beta-site` fails until they
agree. To see it as production serves it:

```sh
node server/site.mjs build --out /tmp/whim-site/site   # names each deploy value it needs; any valid one will do
cp deploy/cloudrun/Caddyfile /tmp/whim-site/Caddyfile
docker build -t whim-site-preview -f deploy/cloudrun/site.Dockerfile /tmp/whim-site
docker run --rm -p 127.0.0.1:8791:8080 whim-site-preview   # http://127.0.0.1:8791
```

## The pages host and going live with association files

`whim.anycognition.ca` is a second site on the same Caddy (design.md D21). Before any of the steps
below matter, the app side must already point at this domain: `WHIM_DOMAIN` in
`release/whim-release.xcconfig` and `src/host/launcher/release-config.ts` must both be
`anycognition.ca` (platform-release-readiness's precondition, held by its own lockstep suite).

1. The first server deploy publishes the homepage, the legal pages, `/support` and `/a/*`. Both `.well-known` paths
   answer `404` — no fingerprint is committed yet.
2. platform-release-readiness task 14.1 commits `release/android-upload-cert.sha256`. The site is
   unaffected: the association-files command still refuses with only the upload fingerprint.
3. platform-release-readiness task 14.2 registers Associated Domains and the App Store Connect
   record. The Apple association file's content doesn't depend on this — it's fixed by the team and
   bundle ids — so serving it before or after this step is harmless.
4. platform-release-readiness task 14.3 uploads the first AAB as a draft and commits
   `release/android-play-signing-cert.sha256`. Run `deploy/deploy.sh --site-only` — both
   `.well-known` files go live together, Play signing fingerprint first.
5. Only after step 4: the closed-testing rollout (Android verifies at install) and platform-release-
   readiness task 14.6's first TestFlight build.

## Operating

On Cloud Run the admin commands run from a laptop as `node server/admin.mjs …` and
`node server/waitlist.mjs …` (section "Firestore stores"). The `$C exec -T whim-server node
server/whim-admin.mjs …` forms below are the VM's: there every command runs from a laptop as
`gcloud compute ssh whim-vm --tunnel-through-iap --command '<command>'`. Compose needs `sudo` and
the project directory: `/opt/whim/.env` is root-only (`0600`), and without it compose can't
interpolate `compose.yaml`. `$C` below stands for
`sudo -H docker compose --project-directory /opt/whim --file /opt/whim/compose.yaml` (the same
string the deploy scripts use, from `deploy/lib.sh`).

- **Logs** — in Logs Explorer (project `WHIM_GCP_PROJECT`; scope it to the `whim-logs` bucket), 30 days
  in the `whim-logs` bucket in `WHIM_GCP_REGION`, which the `_Default` sink feeds (`provision.sh`).
  Structured JSON via `pino`, redacted at the serializer: no request content, ever. Each pino field
  is a typed `jsonPayload` field, and severity comes from the pino level. Save these queries:

  | Query | Filter |
  | --- | --- |
  | One request (the `x-whim-request-id` a client reports) | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" jsonPayload.requestId="<id>"` |
  | Terminal failures, by reason | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" jsonPayload.msg="terminal failure"`, plus `jsonPayload.reason="<code>"` to narrow (`reason` holds the closed failure code, e.g. `plan_failed`, never the sentence the user saw) |
  | Device errors | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" jsonPayload.scope="device"` |
  | Accepted reports | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" jsonPayload.msg="report accepted"` (its `reportId` feeds `reports show` below) |
  | Beta signups refused for their origin | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" jsonPayload.msg="beta signup" jsonPayload.outcome="origin"` (Operating → Beta waitlist) |
  | Browser launch | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" (jsonPayload.msg="boot host" OR jsonPayload.msg="browser launch failed")` (#139's evidence) |
  | Warnings and worse | `resource.type="cloud_run_revision" resource.labels.service_name="whim-server" severity>=WARNING` |

  The alerts add `logName:"run.googleapis.com%2Fstdout"` and join the terms with `AND`. From a
  terminal, pass the same filter to `gcloud logging read '<filter>' --project "$WHIM_GCP_PROJECT"
  --freshness 1d`. On the VM, `log_id("docker")` takes the place of the two resource terms, and the
  Ops Agent (`deploy/vm/ops-agent.yaml`, installed by `bootstrap.sh`) ships both containers'
  json-file logs, 1–4 s behind; `labels.compose_service="whim-server"` or `="caddy"` picks a
  container. A line that isn't JSON (a crash trace) arrives as the string `jsonPayload.log` with no
  severity, and a line over 16 KiB arrives split into unparsed pieces. Fallback on the VM:
  `$C logs --since 24h whim-server` (or `logs -f`). If entries stop arriving there, check
  `systemctl is-active google-cloud-ops-agent-fluent-bit` and `journalctl -u google-cloud-ops-agent`.
- **Alerts** — every plain `deploy/cloudrun/deploy.sh` applies `deploy/monitoring/` (policy JSON,
  the uptime check's settings, the log metric) and emails everything to `WHIM_ALERT_EMAIL` ("Smoke
  and alerts" above). Tune a threshold by editing the file and running a plain deploy. Every log
  filter selects the Cloud Run server, so a return to a VM retargets them before `provision.sh`
  applies them. What each email means and the first thing to run:

  | Alert | Fires when | Rate | First command |
  | --- | --- | --- | --- |
  | Whim: API down | `https://<WHIM_API_HOST>/health` (checked every 5 min from 3 regions) failed its last two checks in at least two regions | while it lasts | `deploy/cloudrun/smoke.sh --no-live` from a laptop: it names the failing layer |
  | Whim: new report | a user sent a report; the email names its id and reason only | at most 1 per 5 min | `node server/admin.mjs reports show <id>` (then `reports list` for any the rate limit folded in) |
  | Whim: generation failures | more than 5 `terminal failure` lines in an hour (log metric `whim-terminal-failures`) | while it lasts | `node server/admin.mjs usage --days 1` for counts by reason, then the "Terminal failures" query above. A provider outage ends runs as `provider_unavailable` terminals, so it can fire this alert too, next to "AI provider unavailable" |
  | Whim: credit exhausted | a `budget_exhausted` refusal (`jsonPayload.msg="request" jsonPayload.error="budget_exhausted"`), or any model call the provider refused for lack of credit: a `402`, or a `403` once the key's own limit is spent (`jsonPayload.msg="model call" jsonPayload.errorKind="credit"`, and `jsonPayload.scope="run" jsonPayload.msg="provider credit exhausted"` mid-generation) | at most 1 per hour | check the account at https://openrouter.ai/settings/credits and the production key's own limit, then top up or raise it |
  | Whim: credit running low | the OpenRouter account is under `WHIM_LOW_BALANCE_ALERT_USD` (`jsonPayload.scope="credit" jsonPayload.msg="account balance low"`), or its balance could not be read for 15 minutes (`jsonPayload.msg="account balance unreadable"`) | at most 1 per day | low: top up at https://openrouter.ai/settings/credits. Unreadable: read `lookupFailed` on the line; `http_status` with a new key usually means the key can't read `/api/v1/credits` |
  | Whim: AI provider unavailable | the provider breaker opened: `jsonPayload.msg="provider breaker open"`, after 4 consecutive upstream model failures (a 5xx, a rate limit, a network error or a timeout) within 3 minutes | at most 1 per hour | read `errorKind` and `status` on that line, check https://status.openrouter.ai; the first admission after the cooldown probes the provider: a completed probe closes the breaker itself, a probe that fails upstream re-opens it and logs the line again (`reopened: true`), and a probe that fails with a `401`, `402` or `400` closes it so the credit check can answer. Only engineer-model calls count (plan or repair under a `WHIM_PLAN_MODEL`/`WHIM_REPAIR_MODEL` override do not); a refusal by the open breaker has `jsonPayload.refusedBy="breaker"` on its `request` line, a mid-call `provider_unavailable` does not |
  | Whim: device error | a phone sent a diagnostic at `ERROR` or above | at most 1 per hour | the "Device errors" query above, plus `severity>=ERROR` |
  | Whim: purge job failed | the Cloud Run Job `whim-purge` logged at `ERROR` or above | at most 1 per hour | `gcloud run jobs executions list --job whim-purge --region us-east4 --limit 5` (section "Firestore stores") |
  | Whim monthly spend (budget) | GCP spend on `WHIM_BILLING_ACCOUNT` for this project passes 50, 90 or 100 % of `WHIM_MONTHLY_BUDGET` | once per threshold per month | the Billing reports page for the project, by service |

  While the provider breaker is open, generate, clarify and rewrite refuse at once with
  `provider_unavailable` and a `Retry-After` of the seconds left in the cooldown, using no daily unit
  and no slot. The server reads three settings, which the deploy scripts forward from the operator values
  file (see the table above): `WHIM_PROVIDER_BREAKER_FAILURES` (default `4`; `0` turns the breaker
  off), `WHIM_PROVIDER_BREAKER_WINDOW_MS` (`180000`, how close together the failures must fall) and
  `WHIM_PROVIDER_BREAKER_COOLDOWN_MS` (`60000`, how long it refuses before the next admission
  probes the provider). The breaker's state is in memory, so a restart closes it.

  The credit readings behind the two credit alerts are cached for a minute (`WHIM_CREDIT_CACHE_TTL_MS`)
  and dropped at once when a model call finds the credit gone. **A reading that fails admits the request**, so OpenRouter's
  account endpoints going down doesn't take Whim down: the request logs `operator credit lookup failed open`,
  the next one tries again, and until it works the other reading, the daily limits and OpenRouter's
  own refusals are what bound spending.

  **One `402` is not exhausted credit.** OpenRouter holds the estimated cost of running calls against
  a share of the account's credit; when a few calls at once fill it, the next is refused for some
  seconds with `limit_source: openrouter_in_flight_budget`. The server waits and tries again
  (`waiting for in-flight budget`, with `waitMs`), and a call that still doesn't fit fails with
  `errorKind: "in_flight_budget"`: the person is asked to try again shortly (`server_busy`,
  `policy_unavailable`, or a run ending as `provider_busy`). The credit alert stays quiet, but each
  `provider_busy` run counts as a failed build, so more than five in an hour send the
  generation-failures email. Seeing it often means it is time to top up.

  "While it lasts" means one email when the condition starts and one when it clears. The budget
  (created by `provision.sh`) also emails the billing account's admins.
- **Reports** — `$C exec -T whim-server node server/whim-admin.mjs reports list [--since N] [--limit N] [--json]`,
  `reports show <id> [--json]`, `reports purge`.
- **Usage and cost** — `$C exec -T whim-server node server/whim-admin.mjs usage [--days N] [--top N] [--json]`
  — cost per generation, per device and per day, from the ledger.
- **Beta waitlist** — the signups from `/beta`, in `waitlist.db` under `WHIM_DATA_DIR` (on Cloud
  Run, the Firestore collections `waitlist` and `waitlistSuppressed`). No HTTP route reads it; the
  waitlist command is the only way in. `export` prints CSV
  (`email,platform,updates_opt_in,updates_consent_at,notice_id,created_at,updated_at`, times in UTC,
  oldest signup first) to stdout. The third column was `updates_opt_out`, inverted, before the
  opt-in model (decision #77):

  ```sh
  $C exec -T whim-server node server/whim-waitlist.mjs export                         # everyone
  $C exec -T whim-server node server/whim-waitlist.mjs export --platform android      # ios | android | other
  $C exec -T whim-server node server/whim-waitlist.mjs export --updates-ok            # only rows with news consent
  $C exec -T whim-server node server/whim-waitlist.mjs remove someone@example.com     # any casing
  $C exec -T whim-server node server/whim-waitlist.mjs updates someone@example.com on # on | off
  $C exec -T whim-server node server/whim-waitlist.mjs restore someone@example.com    # lifts a removal
  ```

  **News consent.** The page's box is an unticked opt-in ("Email me news about Whim") that the form
  requires since notice `beta-4`: a signup without it stores nothing. Rows without consent are
  withdrawals and signups from before that. `--updates-ok` is exactly the `updates_opt_in=true` rows.
  Once consent is off (an unticked re-signup, or `updates … off`), no signup turns it back on. Only
  `updates <email> on` does, and only on a written request from that address; it records `written-request` as the wording. A withdrawn row keeps its old
  `updates_consent_at` as the record, with `updates_opt_in=false`, so pick news recipients with
  `--updates-ok`, never from that column. `updates` exits 1 when the address isn't on the list.

  **Removal.** `remove` deletes the row and keeps a fingerprint of the address (the fingerprint key,
  Cloud Run → Firestore stores). A later signup with that address stores nothing, and the page still
  says thanks. It exits 0 either way and says whether a row existed, so it also blocks an address
  that never signed up. Fingerprints are deleted 730 days after the removal. `restore <email>`
  deletes the fingerprint, on that person's written request only (exit 1 when none is kept); they
  then sign up again.

  **Testers don't come from this list.** `/beta` gives the open ways in: the public TestFlight link on
  iPhone; on Android, joining the Google group `whim-beta-testers` (the closed test's tester list in
  Play Console → Testing → Closed testing → the track → Testers) and then opening the Play test page.
  The policy limits what we do with that group: its member list is used only to run the test and
  copied nowhere, a request to be removed is done within 10 business days, a member goes 730 days
  after joining at the latest (Google Groups shows the joining date; no job does this), and the group
  is deleted once the test no longer needs it. Only the group's owners and managers may view members.
  Nobody is emailed for signing up. The form is for news and for people with another phone. Rows are
  deleted 730 days after their last signup (the purge runs at boot and hourly), the period the
  privacy policy publishes. In dev, `node server/waitlist.mjs …` runs the same command
  against the local `WHIM_DATA_DIR`. The route's limits are `WHIM_MAX_BODY_BYTES_BETA` (4096, a
  default in `server/src/config.ts`), `WHIM_BETA_LIMIT_PER_CLIENT_HOUR` (10, per forwarded client
  address, held only in memory) and `WHIM_BETA_LIMIT_PER_DAY` (2000). The last two are operator
  values: set them in `~/.config/whim/deploy.env` and run a full deploy. Before an event where many
  people share one network (a venue's Wi-Fi reaches the server as one address), raise
  `WHIM_BETA_LIMIT_PER_CLIENT_HOUR`, e.g. to 200. A refused or malformed signup lands on
  `/beta/retry`; its log line (`jsonPayload.msg="beta signup"`) carries only `outcome` and
  `requestId` (plus `errorClass` on `error`), never the address. The outcomes are `stored`,
  `updated`, `suppressed` (a removed address: nothing stored), `unticked` (no news box, and no consent
  to withdraw: retry, nothing stored), `invalid`, `origin`, `limited`, `trap` and `error`. `origin` is a post whose `Origin` header is present and isn't the pages
  origin, `null` included; a post without one is accepted. The pages host sends
  `Referrer-Policy: strict-origin-when-cross-origin`, so browsers send the real origin. Count them
  with the "Beta signups refused for their origin" query: a few are a privacy tool rewriting
  `Origin` to `null`, a burst is another site posting through its visitors' browsers.
- **Sending beta emails** — from the support mailbox (Zoho), one recipient per message or everyone
  in BCC, never To or CC. Every email ends with the identification footer from
  `deploy/site/legal-identity.json` (`legalName`, `streetAddress`, `locality`, `contactEmail`:
  AnyCognition Inc., 575 Borbridge Avenue, Ottawa, Ontario, Canada, support@whim.anycognition.ca)
  and a stop line ("Reply STOP, or write to support@whim.anycognition.ca, and we'll stop"). Handle a
  stop within 10 business days: `updates <email> off` for news, `remove <email>` to leave the list.
  The CASL position, plainly:
  - **No invitations.** The page says the list is used for news only (notice `beta-4`), so nobody on
    it is sent an invitation. Never upload its addresses to App Store Connect or Play Console.
  - **News needs express consent.** An email about Whim that nobody asked for in writing is a commercial electronic message:
    send it only to `export --updates-ok`. None of the 5 people who signed up before the opt-in
    model has consent. Those who had ticked the old "don't email me" box get it back only in
    writing; the others by ticking the new box or in writing.
  - **Known gap.** There is no confirmation email (double opt-in needs an outbound mail service and
    SPF/DKIM records), so someone can sign up another person's address. Every email
    says why it came and how to leave.
- **Moving the waitlist to the opt-in model** — once, at the waitlist-hardening rollout, from the
  merged `main` checkout on a laptop, with the three exports of "Firestore stores". `$SCRATCH` is
  the session's scratch directory, never `~/.config/whim/`. The migration prints fingerprint
  prefixes, never an address.
  1. **Texas notice.** `docs/legal/change-process.md` §8 applies to any change in what the privacy
     policy says Whim collects or keeps, and this one adds the consent record and the removal
     fingerprint. If it applies, file the Google Play significant-change notice first, then set
     `effectiveDates.privacy` in `deploy/site/legal-identity.json` to its effective date (at least
     3 days after filing) or later, commit, and deploy from that commit. Log it in §8's table.
  2. **The key.** Create `whim-waitlist-fingerprint-key` ("Firestore stores"). Every step below
     needs it, the pre-deploy dry run included.
  3. **Before the deploy, read only:**

     ```sh
     node server/waitlist.mjs export | tail -n +2 | wc -l                       # expect 5
     node server/admin.mjs migrate-waitlist > "$SCRATCH/migrate-1-dry.txt"      # expect totals: 5 planned, 0 already migrated, 5 total
     date +%s000 > "$SCRATCH/deploy-start.txt"
     ```

  4. **Deploy and smoke.** `deploy/cloudrun/deploy.sh`, then three trap posts, which store nothing:

     ```sh
     B='email=smoke@example.com&platform=other&hp_ref=x' U=https://api.whim.anycognition.ca/beta/signup
     curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' -H 'Origin: https://evil.example' --data "$B" "$U"          # 303 …/beta/retry
     curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' -H 'Origin: https://whim.anycognition.ca' --data "$B" "$U" # 303 …/beta/thanks
     curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' --data "$B" "$U"                                           # 303 …/beta/thanks
     curl -sI https://whim.anycognition.ca/beta | grep -i referrer-policy        # strict-origin-when-cross-origin
     curl -s https://whim.anycognition.ca/beta | grep -c 'Email me news about Whim'   # 1
     ```

     Cloud Logging then shows outcomes `origin` and `trap`, with no address.
  5. **Migrate and verify:**

     ```sh
     node server/admin.mjs migrate-waitlist > "$SCRATCH/migrate-2-dry.txt"           # expect 5 planned
     node server/admin.mjs migrate-waitlist --apply > "$SCRATCH/migrate-3-apply.txt"  # exit 0; 5 migrated, then "verified: …"
     node server/admin.mjs migrate-waitlist > "$SCRATCH/migrate-4-dry.txt"           # expect totals: 0 planned, 5 already migrated, 5 total
     diff <(grep -E '^planned ' "$SCRATCH/migrate-1-dry.txt" | cut -d' ' -f2- | sort) \
          <(grep -E '^already-migrated ' "$SCRATCH/migrate-4-dry.txt" | cut -d' ' -f2- | sort)   # expect no output
     awk -v t="$(cat "$SCRATCH/deploy-start.txt")" '{ for (i = 1; i <= NF; i++) if ($i ~ /^updatedAt=/ && substr($i, 11) + 0 >= t) print $2 }' "$SCRATCH/migrate-4-dry.txt"
     node server/waitlist.mjs export | tail -n +2 | wc -l                       # 5, plus any new signup
     ```

     A signup after the deploy is stored in the new model, so it shows as `already-migrated`: in
     step 5's first dry run (fewer than 5 planned only when one of the 5 re-signed), as an extra `>`
     line in the diff, and in the `awk` listing of rows written since the deploy started. A
     re-signed row shows as a `<`/`>` pair whose `updatedAt` is in that listing. Anything else in
     the diff is a problem. Exit codes: 0 done (and, with `--apply`, verified); 1 a usage error;
     2 an unreadable row (every row listed, nothing written) or a failed verification (one `VERIFY
     FAILED <prefix>: <reason>` line each): stop there. The apply never rewrites a migrated row, so
     a rerun after the fix is safe.
  6. **Rolling back.** Never deploy an image from before the opt-in model (older than `349032c1`):
     nothing writes its `updatesOptOut` field any more, so it would take every row without one as
     willing to get news. Every image since then decides from `updatesOptIn` alone, so on Firestore any
     of them reads today's rows correctly. A SQLite `waitlist.db` loses its `updates_opt_out` column the
     first time this version opens it, and an older image then refuses to start on that file ("no such
     column: updates_opt_out"). To go back on that file, stop the server and run
     `sqlite3 waitlist.db 'ALTER TABLE waitlist ADD COLUMN updates_opt_out INTEGER NOT NULL DEFAULT 1'`.
- **Daily limits and a launch day** — every daily limit is an operator value, so changing one is a
  config deploy and no code edit. Unset keeps the default:

  | Per UTC day | Per phone | Everyone together |
  | --- | --- | --- |
  | builds and changes (`/v1/generate`) | `WHIM_LIMIT_GENERATIONS_PER_DEVICE_DAY`, 10 | `WHIM_LIMIT_GENERATIONS_PER_DAY`, 100 |
  | clarify | `WHIM_LIMIT_CLARIFY_PER_DEVICE_DAY`, 30 | `WHIM_LIMIT_UNARY_PER_DAY`, 500, shared with rewrite |
  | rewrite | `WHIM_LIMIT_REWRITE_PER_DEVICE_DAY`, 30 | the same 500 |
  | safety checks for builds in line | `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY`, 12 | `WHIM_LIMIT_POLICY_CHECKS_PER_DAY`, 150 |

  The "everyone" column is what bounds a day's spend. Past it a route answers `429 server_busy` with
  `Retry-After` set to the next UTC midnight. A new app cost about $0.024 on average before the price caps (measured
  2026-12-22), so 100 builds are about $2.50 a day.

  For a launch day, add these to `~/.config/whim/deploy.env` (1,000 builds, about $25):

  ```sh
  WHIM_LIMIT_GENERATIONS_PER_DAY=1000
  WHIM_LIMIT_UNARY_PER_DAY=5000
  WHIM_LIMIT_POLICY_CHECKS_PER_DAY=1500
  ```

  Then raise the production key's own limit and the account balance to cover it (section "OpenRouter
  key"), and run `deploy/cloudrun/deploy.sh --tag <the commit /health reports>`: it restarts the
  server on the same image with the new values, dropping the builds in flight. Take the lines out
  and run it again afterwards.

  A capacity profile (below) never carries a limit (no key containing `_LIMIT_`), a retention period
  or `NODE_ENV` by construction. The anonymous stream probe has its own tiny pool,
  `WHIM_LIMIT_PROBE_CONCURRENCY` (2), so probe traffic can never crowd the paid routes; it is a
  default in `server/src/config.ts`, not an operator value.
  A generation that finds every slot busy is checked by the content policy before it takes a place
  in line. That check first admits a `policy-check` ledger row (id `<request id>:policy-check`)
  against `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY` and `WHIM_LIMIT_POLICY_CHECKS_PER_DAY`,
  so leaving and rejoining the line can't call the classifier without bound (#120). The row carries
  the check's tokens and cost and is never refunded. A refusal in line also settles a `generate`
  row `refused` / `content_policy` with cost 0 and spends its unit, as on a free slot; `usage`
  counts that refusal once. `usage` lists `policy-check` as its own kind and adds the row's cost to
  its generation's.

## Log retention on the VM

The privacy policy deletes connection data and logs within 90 days (the disclosure manifest's
`connection-logs` maximum). `compose.yaml` rotates the containers' json-file logs by size only, so
at low traffic lines holding IP addresses would stay for months. `deploy/vm/log-age-cap.sh` enforces
the age: `whim-log-age-cap.timer` runs it daily (catching up after downtime). Under
`/var/lib/docker/containers` it deletes rotated files (`*-json.log.N`) last written more than 89
days ago and removes older lines from the rest in place. It never edits a container's active
`*-json.log`: the Ops Agent tails it, and a file that shrinks is re-read from the start, which would
ship every kept line to Cloud Logging again (and could trip the log-based alerts). When an active log
holds a line older than 89 days, the script recreates that compose service instead
(`docker compose up -d --force-recreate --no-deps <service>` in `/opt/whim`): the new container
starts a new log, and Docker removes the old container's directory, logs included. That service is
down for a few seconds, and it only happens after 89 days without a deploy, since every deploy
recreates the containers. A log whose lines carry no readable time never causes a recreate; a
container with old lines that is no service of the `whim` project fails the run, naming it. 89 days
plus the one-day timer period stays within 90; the server acceptance suite fails if the cap outgrows
the manifest. `bootstrap.sh` installs it, so on a VM bootstrapped earlier, rerun `bootstrap.sh` to
add it. Check it with `sudo systemctl list-timers 'whim-log-age-cap*'` (next and last run) and
`sudo journalctl -u whim-log-age-cap.service` (what each run removed or recreated).

This covers only the log files on the VM. What reaches Cloud Logging is kept 30 days in the regional
`whim-logs` bucket (`provision.sh`).

## Minimum supported build

The server turns away any `/v1` request whose build is below its platform's minimum with
`426 update_required` ("Update Whim to the latest version to keep using its AI features."), before
any admission, ledger row or model call. It covers every `/v1` route. `/health` stays open and
reports the live values as `minBuild`. There is one value per platform, because a bug usually
belongs to one:

| Variable | Compared with |
|---|---|
| `WHIM_MIN_BUILD_IOS` | the iOS build number (`CFBundleVersion`) the app sends |
| `WHIM_MIN_BUILD_ANDROID` | the Android `versionCode` the app sends |

Both default to `0`, which serves every build. A value is `0` or a positive whole number with no
leading zero. `deploy/deploy.sh` refuses anything else before it builds or changes anything; the
server would refuse to boot on it.

**A self-hosted server's minimum must stay at or below the store build.** The app's update check
asks whichever server it is pointed at, so a self-hosted server's minimum build can open the
update screen, which sends people to the store. A minimum above the store build can never be met.

**A legacy client is refused as soon as either minimum is above `0`.** A build from before the
client envelope (TestFlight build 381237, for one) sends no platform and no build number, so the
server counts it as build `0` on both platforms. Raising only the iOS minimum also turns away every
legacy Android install, and the other way round.

To raise or lower a minimum:

1. **Check the build the stores currently serve on that platform.** iOS: App Store Connect → Whim →
   TestFlight (and the App Store tab once the app is live), the newest build testers and users can
   install. Android: Play Console → Whim → Test and release → each track in use, its newest version
   code. Never set a minimum above that number: nobody on that platform could install a build that
   passes, and every AI feature would stay locked for all of them until the rollback below.
2. **Set the value** in `~/.config/whim/deploy.env`, for example `WHIM_MIN_BUILD_IOS=382000`.
3. **Deploy.** From the commit production runs, `deploy/deploy.sh` reuses that commit's image,
   writes the new value to `/etc/whim/config.env` and restarts the server through the drain.
   `deploy/deploy.sh --tag <that commit's sha>` does the same from any clean, pushed checkout.
4. **Confirm on `/health`.** The deploy's smoke fails unless `/health` reports exactly the values
   in your values file. To check by hand:

   ```sh
   curl -s https://api.whim.anycognition.ca/health
   # {"ok":true,"service":"whim-server","minBuild":{"ios":382000,"android":0}}
   ```

**Rollback:** set the value back (its previous number, or `0` or no line at all to switch that
platform's gate off), redeploy the same way, and confirm on `/health`. It takes effect on the next
request, with no app update involved.

## Capacity profiles, resizing, and the load test

Two committed profiles tie the VM's machine type to the server's concurrency limits (design.md D25):

| Key | `standard` | `event` |
|---|---|---|
| Machine type | `e2-standard-2` | `e2-standard-8` |
| Server memory / shm | 6g / 1gb | 16g / 3gb |
| Concurrent generations | 3 (default) | 15 |
| Synthetic-run contexts | 2 (default) | 6 |
| Concurrent unary calls | 16 (default) | 32 |

The `event` numbers are **estimates** pending task 15.4's recorded load test; treat them as
provisional until `progress.md`'s "Event profile load test" entry replaces this note.

**`standard` caps, load-tested 2026-09-26** (beta-1, replay model, `e2-standard-2`; details in
`openspec/changes/beta-1/progress.md` under 10.2). The rule is the highest pair with a normalized CPU p95
under 70 % and no failed runs. CPU is normalized to the whole machine, so 100 % means both vCPUs are busy.

| Caps (generations / synthetic runs) | Devices | Normalized CPU | Result |
|---|---|---|---|
| 3 / 2 | 3 | peak 42 % | all results, no refusals |
| 3 / 2 | 5 (2 queued) | peak 35 % | all results |
| 5 / 2 | 5 | peak 80 % (run 2); p95 68 % (run 3) | all results |
| 5 / 2 | 7 (2 queued) | peak 61 % (run 2); p95 98 % (run 3) | all results |

Only run 3 measured a p95 (runs 1 and 2 reported peaks, which are informative only). In run 3, cap 5 had a
p95 of 68 % at 5 devices and **98 % at 7 devices**, over the rule, so the default stays at **3 / 2**. The p95 is
nearest-rank, so with 2-second sampling (16–18 samples) it equals the run's maximum. Measure cap 4 with denser
sampling and repeated runs before raising it (#134). The synthetic-run concurrency is capped at the machine's
vCPU count (D25).

**Demo-night checklist:** resize up the day of the event, run the load test once, resize back down
after.

```sh
deploy/resize.sh --profile event      # before the event
deploy/resize.sh --profile standard   # after
```

`resize.sh` checks the region's vCPU quota first (changing nothing if it doesn't fit), then drains
and stops the server, stops the VM, changes its machine type, starts it, waits up to 180 seconds
for an IAP SSH availability probe, confirms the type, and redeploys the running image tag (which
writes the matching profile and runs smoke). Only the harmless readiness probe repeats, every five
seconds; deployment runs once after readiness. A failed step after the drain starts the VM back up
on whatever type it has, waits for SSH again, redeploys that type's profile, and exits non-zero
naming the step — the service never sits on a half-applied resize.

**Load test** (`deploy/loadtest/run.sh`, no OpenRouter key reachable from its image — design.md D26):

```sh
deploy/loadtest/run.sh start                                        # swaps in the replay-model image
deploy/loadtest/run.sh drive --devices 15 --cap 15 --queue-max 50   # at capacity
deploy/loadtest/run.sh drive --devices 16 --cap 15 --queue-max 50   # one over: it waits in line, then completes
deploy/loadtest/run.sh stop                                         # restores production and runs smoke
```

`--queue-max` is the server's `WHIM_QUEUE_MAX`: `50` unless the operator values file sets it, since
the load-test server reads the same `config.env`. With `WHIM_QUEUE_MAX=0`, pass `--queue-max 0`, and
every device past the cap is refused.

`run.sh start` passes the replay image to the VM's compose command through one effective `sudo`
transition. If startup or its health check fails after production is stopped, it restores the base
compose service, runs production smoke, and returns the original failure. A restoration or smoke
failure is reported alongside that original failure; the load-test service is never left running.

`drive` prints a report: `timeToFirstEventMs`/`totalMs` as p50/p95 (a `queued` event counts as a
device's first event); `queued`, the devices that waited in line, and `waitMs`, their wait as
p50/p95/max; `terminals` (`result`/`failure`/`none` counts); `refusals` by `ApiError` code
(`server_busy` is expected only once `devices` exceeds `cap` + `queue-max`); `leakProbe.ok` (two
rounds of `cap` fresh devices that must each get a slot at once, proving no slot leaked and the line
is empty); `peak.peakCpuPercent`/`peakMemoryPercent`, raw/per-core (`200` means both vCPUs of an
e2-standard-2), from the VM's `docker stats` sampler; and `cpu: { cores, samples, p50Percent,
p95Percent, peakPercent }`, the same CPU samples normalized to the whole machine (per-core % ÷
`cores`, the VM's `nproc`, read once over the same ssh as the sampler — never hardcoded). It exits
non-zero on any `failure` terminal (a device that waited past `WHIM_QUEUE_MAX_WAIT_MS` is one), an
unexpected refusal, a number of waiting devices other than the ones past the cap that fit in the
line, or a failed leak probe. Each device gets 300 seconds before the driver gives up on it: a run's
own 120 plus the default longest wait in line.

The cap rule (`specs/server-admission-control`) is: pick the highest generation/synthetic-run cap
pair a load test on the standard machine type sustains with the report's normalized `cpu.p95Percent`
under 70 %, no `failure` terminal, and no unexpected refusal — never the exit code alone, since a run
can exit 0 with the verdict silent on capacity. `peak`/`cpu.peakPercent` are informative only (they
explain a spike the p95 already accounts for); they are never part of the pass/fail decision.

## Rolling back and rotating the key

```sh
deploy/deploy.sh --tag <40-hex sha>   # redeploys a known-good image; never builds
```

`--tag` touches the server image only — it builds and publishes no site, since republishing today's
checkout's pages (privacy's model-id copy, for one) alongside a rolled-back server would serve pages
that describe a server the rollback just replaced. Run `deploy/deploy.sh --site-only` separately if
the site also needs to move.

Roll back with the **current** checkout's `deploy/deploy.sh --tag <sha>`, never by checking out the
older commit and running its `deploy.sh`: an older `deploy/lib.sh` refuses any `deploy.env` line it
doesn't know (`unknown variable WHIM_MIN_BUILD_IOS`), even an empty one.

**Never `--tag` below the beta-1 server image once beta-1 builds are installed.** A server from
before beta-1 rejects the answers beta-1 sends with its clarify questions (it requires the old
`Clarification.answer`), so every rewrite and generation carrying an answer fails with
`400 invalid_request`. No later app build can change what an installed beta-1 build sends, and no
setting on the old image can accept it. To undo a bad server release, `--tag` an earlier image that
is still beta-1 or later (the `commit` its `/health` reported when it was live), or roll forward:
fix on `main` and run `deploy/deploy.sh` without `--tag`.

Rolling back to an image from before `/health` (health-probe-path) leaves a server that only
answers `/healthz`, which Google's front end blocks on the Cloud Run domain: smoke's `/health` check
fails, so `deploy.sh` exits 1 without `done`. An image from before the commit report
(developer-observability) also lacks `commit`, so smoke fails on that check too. The rollback is
live either way. Confirm the rest of the smoke output passed, then roll forward as soon as you can.

Rolling back to an image from before the minimum-build gate drops the gate: that server answers
`/healthz` without `minBuild` and serves every build. Such an image also predates the commit
report, so smoke fails on `commit` as above whatever the minimums; with either minimum raised it
also fails because the server "cannot enforce the configured minimums". Roll forward to an image
with the gate as soon as you can.

**Rolling back the generation line** needs no older image. Set `WHIM_QUEUE_MAX=0` in
`~/.config/whim/deploy.env` and redeploy the running image with `deploy/deploy.sh --tag <sha>`, where
`<sha>` is the `commit` that `/health` reports. From then on a generation that finds every slot busy
gets `429 server_busy` before any stream opens, as it did before the line. The redeploy drains the
old server, so anyone still waiting in line gets the busy `failure` on their stream. To bring the line
back, remove the line (or set a positive number) and redeploy the same way.

Rotating the OpenRouter key: add a new version to `whim-openrouter-api-key` in Secret Manager, then
run `deploy/deploy.sh` (no `--tag`) so it re-reads the latest enabled version and recreates
`whim-server`. The old key can be disabled once the new one is confirmed live via smoke.

## Hardening facts worth knowing before you change the compose file

- `cap_drop: [ALL]` plus `cap_add: [SYS_CHROOT]` — measured, not assumed: Docker's seccomp profile
  allows `chroot` only with `CAP_SYS_CHROOT`, and Chromium's namespace sandbox chroots inside its
  own user namespace to boot at all. Dropping this one capability back in fails the boot self-test;
  everything else effective (`CapEff`/`CapPrm`/`CapAmb`) stays zero.
- `no-new-privileges:true` plus the vendored Chromium/Playwright seccomp profile, byte-identical to upstream `microsoft/playwright` `utils/docker/seccomp_profile.json` at tag `v1.66.1` (sha256 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`; at the next Playwright bump, fetch the file at the new tag from raw.githubusercontent.com, compare `shasum -a 256` against the vendored copy, and rename it to the new version) —
  Never `--no-sandbox`.
- `read_only: true` with a `tmpfs` `/tmp` — the image writes nothing to its own layer at runtime.
- No published server port — Caddy is the only ingress, and it never buffers SSE
  (`flush_interval -1`) or serves a file on the API host.
- The container has no OpenRouter key of its own during a load test, and a `fetch` trap makes any
  missed override a loud failure rather than a silent one.
