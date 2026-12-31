/**
 * server/src/config.ts — the ONE typed, frozen loader for every server-controlled environment
 * variable (design D8, D16; specs/server-admission-control "Admission limits are
 * environment-configurable", specs/server-deployment "Production configuration refuses
 * dev-only modes"). Nothing else in `server/src/` SHALL read `process.env` for a value this
 * module already loads — callers take a `ServerConfig` instead.
 *
 * `loadServerConfig` is pure: it takes the environment as data (never reads `process.env`
 * itself) and returns a frozen `ServerConfig`, or throws `ServerConfigError` naming the first
 * offending variable. `opts.now` overrides the clock `ServerConfig.now` carries forward for the
 * UTC-day arithmetic admission and the ledger need (spec: "The time source used for UTC-day
 * arithmetic SHALL be injectable") — it does not affect parsing.
 *
 * Every keep-period is capped by the current disclosure manifest (legal-surface-v2 D9,
 * specs/device-records "A configured keep-period never exceeds its published maximum"): a value
 * above its category's published maximum refuses to load, naming the variable and the maximum.
 * `server/config-check.mjs` runs this same parse for `deploy/deploy.sh`.
 */
import { MANIFESTS, keepLimit, latestVersion, type CategoryId } from '../../contract/src/disclosure-manifest';
import type { MaxPrice, ProviderQuantization, ProviderRouting, ProviderSort, SilenceLimits } from './openrouter';

export interface ServerConfig {
  readonly nodeEnv: string;
  readonly serverHost: string;
  readonly serverPort: number;
  readonly dataDir: string;
  /** `WHIM_STORE_BACKEND` (durable-server-stores D1): where every server store lives — `'sqlite'`
   *  (the default: `node:sqlite` files under `dataDir`) or `'firestore'`. */
  readonly storeBackend: StoreBackend;
  /** `WHIM_FIRESTORE_DATABASE`: the Firestore Native database the `'firestore'` backend opens, in
   *  the project of the server's Google credentials. Defaults to `(default)`. */
  readonly firestoreDatabase: string;
  /** `'stub'` selects the no-spend UI pipeline; anything else (including unset) is the real one. */
  readonly pipeline: 'real' | 'stub';
  /** `WHIM_STUB_DELAY_MS`: how long the stub pipeline waits before each event it emits (default
   *  200), so a device test can make a stub build slow enough to line others up behind it.
   *  Stub-only: set without `WHIM_PIPELINE=stub`, which production refuses, it refuses to load. */
  readonly stubDelayMs: number;
  readonly devLogSink: boolean;
  readonly devLogFile: string;
  readonly logLevel: string;
  readonly logJson: boolean;
  /** Absent outside production (a stub-mode server can run with no key). */
  readonly openRouterApiKey: string | undefined;
  readonly rewriteModel: string | undefined;
  readonly engineerModel: string | undefined;
  /** `WHIM_PROVIDER_SORT` (design D3) — unset means no `provider.sort` on any request. */
  readonly providerSort: ProviderSort | undefined;
  /** `WHIM_PROVIDER_QUANTIZATIONS` (beta-1 D12) — the quantizations OpenRouter may route to; unset
   *  means no `provider.quantizations` on any request. */
  readonly providerQuantizations: readonly ProviderQuantization[] | undefined;
  /** `WHIM_MAX_PRICE_SHORT` and `WHIM_MAX_PRICE_CODE` (cost-guardrails D4) — the most a provider may
   *  charge for the short calls (safety check, clarify, rewrite, internal plan, summary), and for
   *  writing and repairing code. `undefined` (the value `off`) sends no cap. */
  readonly maxPriceShort: MaxPrice | undefined;
  readonly maxPriceCode: MaxPrice | undefined;
  /** `WHIM_FIRST_OUTPUT_SHORT_MS`, `WHIM_OUTPUT_GAP_SHORT_MS` and their `_CODE_` pair: how long a
   *  provider may send nothing, before its first output and between two pieces of it, on the same two
   *  kinds of call as the price caps. */
  readonly silenceShort: SilenceLimits;
  readonly silenceCode: SilenceLimits;
  readonly limitGenerationsPerDeviceDay: number;
  readonly limitGenerationsPerDay: number;
  readonly maxConcurrentGenerations: number;
  /** `WHIM_QUEUE_MAX` (beta-1 D8): how many generations may wait in line for a slot. `0` means no
   *  line: a generation that finds every slot busy is refused `server_busy` at once. */
  readonly queueMax: number;
  /** `WHIM_QUEUE_MAX_WAIT_MS` (beta-1 D8): how long a generation may wait in line before its stream
   *  ends in a `failure`. */
  readonly queueMaxWaitMs: number;
  readonly synthrunConcurrency: number;
  readonly limitClarifyPerDeviceDay: number;
  readonly limitRewritePerDeviceDay: number;
  /** ONE global daily ceiling shared by `/v1/clarify` and `/v1/rewrite` together — the per-device
   *  limits above cannot bound spend on their own, because a client can mint a fresh device id per
   *  request. Counted across both kinds, so the pair can never exceed this many admissions a day. */
  readonly limitUnaryPerDay: number;
  readonly maxConcurrentUnary: number;
  /** The `/healthz/sse` probe pool — anonymous, tiny, and never the unary pool. */
  readonly maxConcurrentProbes: number;
  readonly limitReportsPerDeviceDay: number;
  readonly limitReportsPerDay: number;
  /** `POST /v1/diagnostics`: records one device may send per UTC day, and records every device
   *  together may send per UTC day (developer-observability D4). */
  readonly limitDiagnosticsPerDeviceDay: number;
  readonly limitDiagnosticsPerDay: number;
  /** Content-policy checks for generations waiting in line (`policy-check` ledger rows): per device
   *  per UTC day, and across every device per UTC day. Fresh device ids defeat the first alone; the
   *  second is what bounds the classifier spend. */
  readonly limitPolicyChecksPerDeviceDay: number;
  readonly limitPolicyChecksPerDay: number;
  readonly maxBodyBytesUnary: number;
  readonly maxBodyBytesGenerate: number;
  readonly maxBodyBytesReport: number;
  readonly maxPromptBytes: number;
  readonly maxReportSourceBytes: number;
  /** `POST /beta/signup` (beta-waitlist D3): the body cap, the signups one client address may make
   *  in a sliding hour, and the signups everyone together may make per UTC day. */
  readonly maxBodyBytesBeta: number;
  readonly betaLimitPerClientHour: number;
  readonly betaLimitPerDay: number;
  /** `WHIM_WEB_ORIGIN`: the pages site's origin, which the signup route redirects to (`https://`
   *  + `WHIM_WEB_HOST` on the VM). Required in production; a local default elsewhere. */
  readonly webOrigin: string;
  /** `WHIM_WAITLIST_FINGERPRINT_KEY` (waitlist-hardening ruling 5): the HMAC key of waitlist removal
   *  fingerprints, from Secret Manager in production. Required, and never the dev key, in
   *  production and on the `firestore` backend (an operator command on a laptop writes production
   *  fingerprints too); on SQLite outside production it defaults to `DEV_WAITLIST_FINGERPRINT_KEY`.
   *  Never logged or exported. */
  readonly waitlistFingerprintKey: string;
  readonly unaryModelTimeoutMs: number;
  readonly generationMaxMs: number;
  /** Non-negative decimal USD amounts — the limits that are NOT positive integers. `minCreditUsd`
   *  is what the OpenRouter key's own limit may fall to, `minBalanceUsd` what the account may, before
   *  new work is refused; under `lowBalanceAlertUsd` in the account the owner gets an email. */
  readonly minCreditUsd: number;
  readonly minBalanceUsd: number;
  readonly lowBalanceAlertUsd: number;
  readonly creditCacheTtlMs: number;
  /** `WHIM_PROVIDER_BREAKER_FAILURES` (generation-reliability D8): consecutive upstream model
   *  failures that open the provider breaker. `0` disables it. */
  readonly providerBreakerFailures: number;
  /** `WHIM_PROVIDER_BREAKER_WINDOW_MS`: the failures must all fall within this long of the first. */
  readonly providerBreakerWindowMs: number;
  /** `WHIM_PROVIDER_BREAKER_COOLDOWN_MS`: how long an open breaker refuses before its probe. */
  readonly providerBreakerCooldownMs: number;

  readonly policyTimeoutMs: number;
  /** `WHIM_POLICY_ATTEMPT_TIMEOUT_MS`: the bound on each of the policy check's (at most two)
   *  classifier calls, from 500 to `policyTimeoutMs`. */
  readonly policyAttemptTimeoutMs: number;
  readonly reportRetentionDays: number;
  readonly ledgerRetentionDays: number;
  /** `WHIM_USAGE_IDLE_DAYS`: a lifetime usage row not credited for more than this many days is
   *  purged (specs/device-records). */
  readonly usageIdleDays: number;
  readonly drainTimeoutMs: number;

  /** The lowest build each platform may use `/v1` with (`WHIM_MIN_BUILD_IOS`/`_ANDROID`,
   *  app-update-gate). `0`, the default, turns the gate off for that platform. */
  readonly minBuildIos: number;
  readonly minBuildAndroid: number;

  /** `WHIM_COMMIT`: the full git SHA the image was built from, baked in by `deploy/Dockerfile`'s
   *  build arg (developer-observability D13), or `"unknown"` for any other build. */
  readonly commit: string;

  /** Injectable clock for UTC-day arithmetic (admission, the usage ledger). Defaults to
   *  `Date.now`; override via `loadServerConfig`'s `opts.now`. */
  readonly now: () => number;
}

export const STORE_BACKENDS = ['sqlite', 'firestore'] as const;
export type StoreBackend = (typeof STORE_BACKENDS)[number];

/** Thrown by `loadServerConfig` naming the exact offending variable — never a batch of unrelated
 *  failures, so a caller (or an operator reading boot output) fixes one thing and re-runs. */
export class ServerConfigError extends Error {
  constructor(
    public readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = 'ServerConfigError';
  }
}

function readPositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ServerConfigError(name, `${name} must be a positive integer, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

/** The shortest classifier attempt bound `WHIM_POLICY_ATTEMPT_TIMEOUT_MS` may set. */
const MIN_POLICY_ATTEMPT_TIMEOUT_MS = 500;

/** An integer from `MIN_POLICY_ATTEMPT_TIMEOUT_MS` to the overall policy deadline. A default above a
 *  shortened deadline refuses too, saying so, rather than being silently cut. */
function readPolicyAttemptTimeout(env: NodeJS.ProcessEnv, policyTimeoutMs: number): number {
  const name = 'WHIM_POLICY_ATTEMPT_TIMEOUT_MS';
  const ms = readPositiveInt(env, name, 4500);
  if (ms < MIN_POLICY_ATTEMPT_TIMEOUT_MS || ms > policyTimeoutMs) {
    const source = env[name] === undefined ? ' (its default)' : '';
    throw new ServerConfigError(
      name,
      `${name} is ${ms}${source}; it must be an integer from ${MIN_POLICY_ATTEMPT_TIMEOUT_MS} to WHIM_POLICY_TIMEOUT_MS (${policyTimeoutMs}).`,
    );
  }
  return ms;
}

function readNonNegativeInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new ServerConfigError(name, `${name} must be a non-negative integer, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

/** Each keep-period variable and the manifest category whose published maximum caps it. Server log
 *  retention is not here because the server sets none: Docker's size-rotated log files hold it. */
const KEEP_PERIOD_CATEGORIES = {
  WHIM_REPORT_RETENTION_DAYS: 'reports',
  WHIM_LEDGER_RETENTION_DAYS: 'usage-records',
  WHIM_USAGE_IDLE_DAYS: 'usage-records',
} as const satisfies Readonly<Record<string, CategoryId>>;

type KeepPeriodVariable = keyof typeof KEEP_PERIOD_CATEGORIES;

/** Every environment variable that sets a keep-period. */
export const KEEP_PERIOD_VARIABLES = Object.keys(KEEP_PERIOD_CATEGORIES) as readonly KeepPeriodVariable[];

/** A positive number of days, no more than the current manifest publishes for the variable's
 *  category. A category the manifest does not keep has a maximum of 0, so any value refuses. */
function readKeepPeriod(env: NodeJS.ProcessEnv, name: KeepPeriodVariable, fallback: number): number {
  const days = readPositiveInt(env, name, fallback);
  const category = KEEP_PERIOD_CATEGORIES[name];
  const version = latestVersion();
  const maximum = keepLimit(MANIFESTS[version], category)?.days ?? 0;
  if (days > maximum) {
    const source = env[name] === undefined ? ' (its default)' : '';
    throw new ServerConfigError(
      name,
      `${name} is ${days} days${source}, above the ${maximum}-day maximum disclosure manifest version ${version} publishes for ${category}.`,
    );
  }
  return days;
}

function readNonNegativeDecimal(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < 0) {
    throw new ServerConfigError(name, `${name} must be a non-negative decimal USD amount, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

/** `0` or a build number in the envelope's own range (`x-whim-build`: up to 15 digits, no leading
 *  zero). Stricter than `Number()`, which would read an empty value as `0` and turn the gate off
 *  without a word. */
const BUILD_NUMBER = /^(0|[1-9]\d{0,14})$/;

function readMinimumBuild(env: NodeJS.ProcessEnv, name: string): number {
  const raw = env[name];
  if (raw === undefined) return 0;
  if (!BUILD_NUMBER.test(raw)) {
    throw new ServerConfigError(name, `${name} must be 0 or a positive integer build number, got ${JSON.stringify(raw)}.`);
  }
  return Number(raw);
}

/** A full git commit SHA, as Cloud Build's `$COMMIT_SHA` gives it. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Unset, or the Dockerfile's own default, is `"unknown"`: an image the release pipeline didn't
 *  build. Anything else must be a full SHA, so `/healthz` never names a commit it can't prove. */
function readCommit(env: NodeJS.ProcessEnv, name: string): string {
  const raw = env[name];
  if (raw === undefined || raw === 'unknown') return 'unknown';
  if (!COMMIT_SHA.test(raw)) {
    throw new ServerConfigError(name, `${name} must be a full 40-character lowercase git commit SHA or "unknown", got ${JSON.stringify(raw)}.`);
  }
  return raw;
}

/** `WHIM_STUB_DELAY_MS`, 200 when unset. Only the stub pipeline reads it, so it refuses to load
 *  without `WHIM_PIPELINE=stub`, which production refuses in turn. */
function readStubDelay(env: NodeJS.ProcessEnv, pipeline: ServerConfig['pipeline']): number {
  if (env.WHIM_STUB_DELAY_MS !== undefined && pipeline !== 'stub') {
    throw new ServerConfigError('WHIM_STUB_DELAY_MS', 'WHIM_STUB_DELAY_MS only applies with WHIM_PIPELINE=stub.');
  }
  return readNonNegativeInt(env, 'WHIM_STUB_DELAY_MS', 200);
}

function readFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  return env[name] === '1';
}

function readString(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  return env[name] ?? fallback;
}

/** An origin and nothing more (no path, no trailing slash), over https — or http outside
 *  production, for a local pages preview. */
function readWebOrigin(env: NodeJS.ProcessEnv, name: string, production: boolean): string {
  const raw = env[name];
  if (raw === undefined || raw === '') return 'http://localhost:8080';
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const schemeAllowed = url?.protocol === 'https:' || (!production && url?.protocol === 'http:');
  if (!schemeAllowed || url?.origin !== raw) {
    throw new ServerConfigError(name, `${name} must be an origin such as https://example.com, with no path, got ${JSON.stringify(raw)}.`);
  }
  return raw;
}

/** The waitlist fingerprint key a SQLite server outside production uses when none is set. Production
 *  and the `firestore` backend refuse it. */
export const DEV_WAITLIST_FINGERPRINT_KEY = 'dev-only-waitlist-fingerprint-key-never-production';

/** The shortest `WHIM_WAITLIST_FINGERPRINT_KEY` that loads: the waitlist stores' own minimum. */
const FINGERPRINT_KEY_MIN_LENGTH = 32;

/** `WHIM_WAITLIST_FINGERPRINT_KEY`: refused (by name, never echoing the value) when set shorter than
 *  the minimum; unset reads as the dev key, which `loadServerConfig` refuses where it must not run. */
function readFingerprintKey(env: NodeJS.ProcessEnv, name: string): string {
  const raw = env[name];
  if (raw === undefined || raw === '') return DEV_WAITLIST_FINGERPRINT_KEY;
  if (raw.length < FINGERPRINT_KEY_MIN_LENGTH) {
    throw new ServerConfigError(name, `${name} must be at least ${FINGERPRINT_KEY_MIN_LENGTH} characters.`);
  }
  return raw;
}

/** Production and the `firestore` backend keep real removal fingerprints, so the dev key never runs
 *  there: an operator command on a laptop writes production fingerprints too. */
function requireFingerprintKey(config: ServerConfig): void {
  if (config.nodeEnv !== 'production' && config.storeBackend !== 'firestore') return;
  if (config.waitlistFingerprintKey === DEV_WAITLIST_FINGERPRINT_KEY) {
    throw new ServerConfigError(
      'WHIM_WAITLIST_FINGERPRINT_KEY',
      'WHIM_WAITLIST_FINGERPRINT_KEY is required in production and on the firestore backend: removed waitlist addresses are fingerprinted with it.',
    );
  }
}

/** `WHIM_STORE_BACKEND` (durable-server-stores D1): unset (or empty) means `sqlite`; any other
 *  value fails configuration loading naming the variable and the allowed values. */
function readStoreBackend(env: NodeJS.ProcessEnv, name: string): StoreBackend {
  const raw = env[name];
  if (raw === undefined || raw === '') return 'sqlite';
  if (!(STORE_BACKENDS as readonly string[]).includes(raw)) {
    throw new ServerConfigError(name, `${name} must be one of ${STORE_BACKENDS.join(', ')}, got ${JSON.stringify(raw)}.`);
  }
  return raw as StoreBackend;
}

const PROVIDER_SORTS: readonly ProviderSort[] = ['price', 'throughput', 'latency'];

/** `WHIM_PROVIDER_SORT` (design D3): unset (or empty) means no provider preference; any other
 *  value fails configuration loading naming the variable and the allowed values. */
function readProviderSort(env: NodeJS.ProcessEnv, name: string): ProviderSort | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!(PROVIDER_SORTS as readonly string[]).includes(raw)) {
    throw new ServerConfigError(name, `${name} must be one of ${PROVIDER_SORTS.join(', ')}, got ${JSON.stringify(raw)}.`);
  }
  return raw as ProviderSort;
}

const PROVIDER_QUANTIZATIONS: readonly ProviderQuantization[] = ['int4', 'int8', 'fp4', 'fp6', 'fp8', 'fp16', 'bf16', 'fp32', 'unknown'];

/** `WHIM_PROVIDER_QUANTIZATIONS` (beta-1 D12): a comma-separated list of OpenRouter quantization
 *  names, entries trimmed and empty ones dropped. Unset or empty means no preference; a name outside
 *  OpenRouter's set fails configuration loading naming the variable and the allowed values. */
function readProviderQuantizations(env: NodeJS.ProcessEnv, name: string): readonly ProviderQuantization[] | undefined {
  const entries = (env[name] ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (entries.length === 0) return undefined;
  const unknown = entries.find((entry) => !(PROVIDER_QUANTIZATIONS as readonly string[]).includes(entry));
  if (unknown !== undefined) {
    throw new ServerConfigError(name, `${name} entries must each be one of ${PROVIDER_QUANTIZATIONS.join(', ')}, got ${JSON.stringify(unknown)}.`);
  }
  return Object.freeze(entries as ProviderQuantization[]);
}

/** `<input>/<output>`, each a plain decimal in USD per million tokens. */
const MAX_PRICE = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/;

/** A provider price cap (cost-guardrails D4): `<input>/<output>` USD per million tokens, or `off` for
 *  none. Unset or empty means the fallback, so a cap is only ever dropped on purpose. A zero would
 *  fit no provider and so mean no cap, which `off` says plainly, so it fails configuration loading. */
function readMaxPrice(env: NodeJS.ProcessEnv, name: string, fallback: string): MaxPrice | undefined {
  const raw = env[name] || fallback;
  if (raw === 'off') return undefined;
  const [, prompt, completion] = MAX_PRICE.exec(raw) ?? [];
  if (!Number(prompt) || !Number(completion)) {
    throw new ServerConfigError(
      name,
      `${name} must be "<input>/<output>" in USD per million tokens, such as ${fallback}, or "off", got ${JSON.stringify(raw)}.`,
    );
  }
  return Object.freeze({ prompt: Number(prompt), completion: Number(completion) });
}

/** The provider routing the composition root hands the OpenRouter client (design D3, beta-1 D12,
 *  cost-guardrails D4). */
export function providerRouting(
  config: Pick<ServerConfig, 'providerSort' | 'providerQuantizations' | 'maxPriceShort' | 'maxPriceCode' | 'silenceShort' | 'silenceCode'>,
): ProviderRouting {
  return {
    sort: config.providerSort,
    quantizations: config.providerQuantizations,
    maxPrice: { short: config.maxPriceShort, code: config.maxPriceCode },
    silence: { short: config.silenceShort, code: config.silenceCode },
  };
}

export function loadServerConfig(env: NodeJS.ProcessEnv, opts?: { now?: () => number }): ServerConfig {
  const nodeEnv = readString(env, 'NODE_ENV', 'development');
  const pipeline: ServerConfig['pipeline'] = env.WHIM_PIPELINE === 'stub' ? 'stub' : 'real';
  const devLogSink = readFlag(env, 'WHIM_DEV_LOG_SINK');
  const openRouterApiKey = env.OPENROUTER_API_KEY;
  const rewriteModel = env.WHIM_REWRITE_MODEL;
  const engineerModel = env.WHIM_ENGINEER_MODEL;
  const generationMaxMs = readPositiveInt(env, 'WHIM_GENERATION_MAX_MS', 600_000);
  const policyTimeoutMs = readPositiveInt(env, 'WHIM_POLICY_TIMEOUT_MS', 10_000);

  const config: ServerConfig = {
    nodeEnv,
    serverHost: readString(env, 'WHIM_SERVER_HOST', '0.0.0.0'),
    serverPort: readPositiveInt(env, 'WHIM_SERVER_PORT', 8787),
    dataDir: readString(env, 'WHIM_DATA_DIR', 'server/.data'),
    storeBackend: readStoreBackend(env, 'WHIM_STORE_BACKEND'),
    firestoreDatabase: env.WHIM_FIRESTORE_DATABASE || '(default)',
    pipeline,
    stubDelayMs: readStubDelay(env, pipeline),
    devLogSink,
    devLogFile: readString(env, 'WHIM_DEV_LOG_FILE', 'server/.logs/device.jsonl'),
    logLevel: readString(env, 'WHIM_LOG_LEVEL', 'info'),
    logJson: readFlag(env, 'WHIM_LOG_JSON'),
    openRouterApiKey,
    rewriteModel,
    engineerModel,
    providerSort: readProviderSort(env, 'WHIM_PROVIDER_SORT'),
    providerQuantizations: readProviderQuantizations(env, 'WHIM_PROVIDER_QUANTIZATIONS'),
    maxPriceShort: readMaxPrice(env, 'WHIM_MAX_PRICE_SHORT', '0.10/0.30'),
    maxPriceCode: readMaxPrice(env, 'WHIM_MAX_PRICE_CODE', '0.30/1.00'),
    // The slowest first output measured by 2026-12-22 took 1.7 s on a short call and 1.1 s on a code
    // one (134 calls), so these cut only a provider that is stuck. Code waits longer because giving
    // up on it costs a 15,000-token prompt, and the draft so far when it stalls partway.
    silenceShort: Object.freeze({
      firstOutputMs: readPositiveInt(env, 'WHIM_FIRST_OUTPUT_SHORT_MS', 15_000),
      outputGapMs: readPositiveInt(env, 'WHIM_OUTPUT_GAP_SHORT_MS', 15_000),
    }),
    silenceCode: Object.freeze({
      firstOutputMs: readPositiveInt(env, 'WHIM_FIRST_OUTPUT_CODE_MS', 45_000),
      outputGapMs: readPositiveInt(env, 'WHIM_OUTPUT_GAP_CODE_MS', 45_000),
    }),
    limitGenerationsPerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_GENERATIONS_PER_DEVICE_DAY', 10),
    limitGenerationsPerDay: readPositiveInt(env, 'WHIM_LIMIT_GENERATIONS_PER_DAY', 100),
    maxConcurrentGenerations: readPositiveInt(env, 'WHIM_MAX_CONCURRENT_GENERATIONS', 3),
    queueMax: readNonNegativeInt(env, 'WHIM_QUEUE_MAX', 50),
    queueMaxWaitMs: readPositiveInt(env, 'WHIM_QUEUE_MAX_WAIT_MS', 180_000),
    synthrunConcurrency: readPositiveInt(env, 'WHIM_SYNTHRUN_CONCURRENCY', 2),
    limitClarifyPerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_CLARIFY_PER_DEVICE_DAY', 30),
    limitRewritePerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_REWRITE_PER_DEVICE_DAY', 30),
    limitUnaryPerDay: readPositiveInt(env, 'WHIM_LIMIT_UNARY_PER_DAY', 500),
    maxConcurrentUnary: readPositiveInt(env, 'WHIM_MAX_CONCURRENT_UNARY', 16),
    maxConcurrentProbes: readPositiveInt(env, 'WHIM_LIMIT_PROBE_CONCURRENCY', 2),
    limitReportsPerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_REPORTS_PER_DEVICE_DAY', 10),
    limitReportsPerDay: readPositiveInt(env, 'WHIM_LIMIT_REPORTS_PER_DAY', 300),
    limitDiagnosticsPerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_DIAGNOSTICS_PER_DEVICE_DAY', 200),
    limitDiagnosticsPerDay: readPositiveInt(env, 'WHIM_LIMIT_DIAGNOSTICS_PER_DAY', 20_000),
    limitPolicyChecksPerDeviceDay: readPositiveInt(env, 'WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY', 12),
    limitPolicyChecksPerDay: readPositiveInt(env, 'WHIM_LIMIT_POLICY_CHECKS_PER_DAY', 150),
    maxBodyBytesUnary: readPositiveInt(env, 'WHIM_MAX_BODY_BYTES_UNARY', 65_536),
    maxBodyBytesGenerate: readPositiveInt(env, 'WHIM_MAX_BODY_BYTES_GENERATE', 1_048_576),
    maxBodyBytesReport: readPositiveInt(env, 'WHIM_MAX_BODY_BYTES_REPORT', 524_288),
    maxPromptBytes: readPositiveInt(env, 'WHIM_MAX_PROMPT_BYTES', 16_384),
    maxReportSourceBytes: readPositiveInt(env, 'WHIM_MAX_REPORT_SOURCE_BYTES', 262_144),
    maxBodyBytesBeta: readPositiveInt(env, 'WHIM_MAX_BODY_BYTES_BETA', 4096),
    betaLimitPerClientHour: readPositiveInt(env, 'WHIM_BETA_LIMIT_PER_CLIENT_HOUR', 10),
    betaLimitPerDay: readPositiveInt(env, 'WHIM_BETA_LIMIT_PER_DAY', 2000),
    webOrigin: readWebOrigin(env, 'WHIM_WEB_ORIGIN', nodeEnv === 'production'),
    waitlistFingerprintKey: readFingerprintKey(env, 'WHIM_WAITLIST_FINGERPRINT_KEY'),
    unaryModelTimeoutMs: readPositiveInt(env, 'WHIM_UNARY_MODEL_TIMEOUT_MS', 60_000),
    generationMaxMs,
    minCreditUsd: readNonNegativeDecimal(env, 'WHIM_MIN_CREDIT_USD', 0.5),
    minBalanceUsd: readNonNegativeDecimal(env, 'WHIM_MIN_BALANCE_USD', 1),
    lowBalanceAlertUsd: readNonNegativeDecimal(env, 'WHIM_LOW_BALANCE_ALERT_USD', 5),
    creditCacheTtlMs: readPositiveInt(env, 'WHIM_CREDIT_CACHE_TTL_MS', 60_000),
    providerBreakerFailures: readNonNegativeInt(env, 'WHIM_PROVIDER_BREAKER_FAILURES', 4),
    providerBreakerWindowMs: readPositiveInt(env, 'WHIM_PROVIDER_BREAKER_WINDOW_MS', 180_000),
    providerBreakerCooldownMs: readPositiveInt(env, 'WHIM_PROVIDER_BREAKER_COOLDOWN_MS', 60_000),

    policyTimeoutMs,
    policyAttemptTimeoutMs: readPolicyAttemptTimeout(env, policyTimeoutMs),
    reportRetentionDays: readKeepPeriod(env, 'WHIM_REPORT_RETENTION_DAYS', 90),
    ledgerRetentionDays: readKeepPeriod(env, 'WHIM_LEDGER_RETENTION_DAYS', 90),
    usageIdleDays: readKeepPeriod(env, 'WHIM_USAGE_IDLE_DAYS', 365),
    drainTimeoutMs: readPositiveInt(env, 'WHIM_DRAIN_TIMEOUT_MS', generationMaxMs + 30_000),

    minBuildIos: readMinimumBuild(env, 'WHIM_MIN_BUILD_IOS'),
    minBuildAndroid: readMinimumBuild(env, 'WHIM_MIN_BUILD_ANDROID'),

    commit: readCommit(env, 'WHIM_COMMIT'),

    now: opts?.now ?? Date.now,
  };

  if (nodeEnv === 'production') {
    if (config.devLogSink) {
      throw new ServerConfigError('WHIM_DEV_LOG_SINK', 'WHIM_DEV_LOG_SINK cannot be enabled in production.');
    }
    if (config.pipeline === 'stub') {
      throw new ServerConfigError('WHIM_PIPELINE', 'WHIM_PIPELINE=stub cannot run in production.');
    }
    if (!config.openRouterApiKey) {
      throw new ServerConfigError('OPENROUTER_API_KEY', 'OPENROUTER_API_KEY is required in production.');
    }
    if (!config.rewriteModel) {
      throw new ServerConfigError('WHIM_REWRITE_MODEL', 'WHIM_REWRITE_MODEL is required in production.');
    }
    if (!config.engineerModel) {
      throw new ServerConfigError('WHIM_ENGINEER_MODEL', 'WHIM_ENGINEER_MODEL is required in production.');
    }
    if (!env.WHIM_WEB_ORIGIN) {
      throw new ServerConfigError('WHIM_WEB_ORIGIN', 'WHIM_WEB_ORIGIN is required in production: the beta signup redirects there.');
    }
  }
  requireFingerprintKey(config);

  return Object.freeze(config);
}
