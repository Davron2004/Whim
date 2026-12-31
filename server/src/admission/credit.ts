/**
 * server/src/admission/credit.ts — the pre-admission operator credit check (design D6a/D6b,
 * cost-guardrails D1; specs/server-admission-control "The server refuses admission when the
 * operator's provider credit is exhausted" and "Admission reads the account's real balance").
 * Route-agnostic: clarify, rewrite and generate call the same primitive.
 *
 * Two readings, because either can run out on its own:
 *  - the key's own limit, `data.limit_remaining` from `GET /api/v1/key` (`null`: no limit), against
 *    `floorUsd`;
 *  - the account's money, `total_credits - total_usage` from `GET /api/v1/credits`, against
 *    `balanceFloorUsd`. A key can have plenty of limit left on an empty account (#321).
 * Each is looked up through an injectable transport and kept in memory for `ttlMs`.
 *
 * Each fails OPEN on its own, deliberately and unlike the content policy: a transport error, a
 * non-2xx status or a malformed body admits the request as far as that reading goes, and is
 * reported so the caller logs a warning. What still bounds spend then is the other reading, the
 * daily limits and the provider's own `402`, which calls `invalidateCreditCache()` so the next check
 * re-queries at once. A balance that has stayed unreadable for `BALANCE_UNREADABLE_MS` is logged as
 * `account balance unreadable`, and one below `balanceAlertUsd` as `account balance low`: both email
 * the owner (`deploy/monitoring/policy-credit-low.json`).
 */
import type { ServerConfig } from '../config';
import type { ServerLogger } from '../logger';
import type { FetchFn } from '../openrouter';

const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits';

/** Bounds the real lookups, so a hanging endpoint fails open instead of stalling admission. */
const DEFAULT_CREDIT_LOOKUP_TIMEOUT_MS = 5000;

/** How long balance lookups may keep failing before the owner is told the check is blind. */
export const BALANCE_UNREADABLE_MS = 15 * 60_000;

export const BALANCE_LOW_MESSAGE = 'account balance low';
export const BALANCE_UNREADABLE_MESSAGE = 'account balance unreadable';

export interface CreditLookupResponse {
  readonly status: number;
  readonly bodyText: string;
}

/** One `GET` each of the operator's key record and account credits. Both resolve with the HTTP status
 *  and raw body text, whatever the status, and reject only on a transport failure (including their
 *  own timeout). */
export interface CreditTransport {
  lookupKey(): Promise<CreditLookupResponse>;
  lookupCredits(): Promise<CreditLookupResponse>;
}

export function createOpenRouterCreditTransport(options: {
  apiKey: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): CreditTransport {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CREDIT_LOOKUP_TIMEOUT_MS;
  const get = async (url: string): Promise<CreditLookupResponse> => {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, bodyText: await response.text() };
  };
  return {
    lookupKey: () => get(OPENROUTER_KEY_URL),
    lookupCredits: () => get(OPENROUTER_CREDITS_URL),
  };
}

export type CreditLookupFailure = 'transport_error' | 'http_status' | 'malformed_body';

export type CreditCheckResult =
  | { ok: true; lookupFailed?: CreditLookupFailure; balanceLookupFailed?: CreditLookupFailure }
  | { ok: false; reason: 'budget_exhausted' };

export interface CreditCheckOptions {
  transport: CreditTransport;
  /** Epoch milliseconds — `ServerConfig.now`. */
  clock: () => number;
  /** `ServerConfig.creditCacheTtlMs`. */
  ttlMs: number;
  /** `ServerConfig.minCreditUsd`: the least the key's own limit may have left. */
  floorUsd: number;
  /** `ServerConfig.minBalanceUsd`: the least the account may hold. */
  balanceFloorUsd: number;
  /** `ServerConfig.lowBalanceAlertUsd`: a balance below this is logged for the alert email. */
  balanceAlertUsd: number;
  /** The server's logger. The balance lines are written under its `scope: 'credit'` child, which the
   *  "credit running low" alert filters on. */
  logger: ServerLogger;
}

/** The check a server with this configuration makes, or none without a transport. */
export function creditCheckOptions(
  transport: CreditTransport | undefined,
  config: Pick<ServerConfig, 'creditCacheTtlMs' | 'minCreditUsd' | 'minBalanceUsd' | 'lowBalanceAlertUsd'>,
  clock: () => number,
  logger: ServerLogger,
): CreditCheckOptions | undefined {
  if (!transport) return undefined;
  return {
    transport,
    clock,
    ttlMs: config.creditCacheTtlMs,
    floorUsd: config.minCreditUsd,
    balanceFloorUsd: config.minBalanceUsd,
    balanceAlertUsd: config.lowBalanceAlertUsd,
    logger,
  };
}

/** A reading in USD; `null` is a key with no limit. */
type Lookup = { ok: true; usd: number | null } | { ok: false; failure: CreditLookupFailure };

/** The body's `data` object, or `undefined` when there is none. */
function dataOf(bodyText: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  // eslint-disable-next-line no-restricted-syntax -- intentional: an unparseable body is the `malformed_body` fail-open case, reported through the check's result
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const data: unknown = (parsed as { data?: unknown }).data;
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `undefined` when the body is not `{ data: { limit_remaining: number | null } }`. */
function parseLimitRemaining(bodyText: string): number | null | undefined {
  const value = dataOf(bodyText)?.limit_remaining;
  return value === null ? null : finite(value);
}

/** `undefined` when the body is not `{ data: { total_credits: number, total_usage: number } }`. */
function parseBalance(bodyText: string): number | undefined {
  const data = dataOf(bodyText);
  const credits = finite(data?.total_credits);
  const usage = finite(data?.total_usage);
  return credits === undefined || usage === undefined ? undefined : credits - usage;
}

async function lookup(query: () => Promise<CreditLookupResponse>, parse: (bodyText: string) => number | null | undefined): Promise<Lookup> {
  let response: CreditLookupResponse;
  try {
    response = await query();
  // eslint-disable-next-line no-restricted-syntax -- intentional: every transport failure fails open by design (D6a); the caller logs the warning from the check's result
  } catch {
    return { ok: false, failure: 'transport_error' };
  }
  if (response.status < 200 || response.status > 299) return { ok: false, failure: 'http_status' };
  const usd = parse(response.bodyText);
  if (usd === undefined) return { ok: false, failure: 'malformed_body' };
  return { ok: true, usd };
}

/** One reading's in-memory cache, keyed by nothing but time (one key, one account, one server). A
 *  failed lookup caches nothing. */
class CachedReading {
  private cached: { usd: number | null; storedAt: number } | undefined;
  private inflight: Promise<Lookup> | undefined;
  /** Bumped by every invalidation, so a lookup that started before it can never repopulate the
   *  cache or be joined by a check that runs after it. */
  private epoch = 0;

  /** The cached value inside its TTL, else a lookup. Concurrent reads with no fresh cache share one
   *  in-flight lookup, and `onLookup` hears its result once. */
  async read(run: () => Promise<Lookup>, clock: () => number, ttlMs: number, onLookup?: (result: Lookup) => void): Promise<Lookup> {
    if (this.cached) {
      const age = clock() - this.cached.storedAt;
      if (age >= 0 && age < ttlMs) return { ok: true, usd: this.cached.usd };
    }
    if (this.inflight) return this.inflight;
    const startedEpoch = this.epoch;
    const pending = run().then((result) => {
      if (this.epoch === startedEpoch) {
        this.inflight = undefined;
        if (result.ok) this.cached = { usd: result.usd, storedAt: clock() };
      }
      onLookup?.(result);
      return result;
    });
    this.inflight = pending;
    return pending;
  }

  invalidate(): void {
    this.epoch++;
    this.cached = undefined;
    this.inflight = undefined;
  }
}

const keyLimit = new CachedReading();
const accountBalance = new CachedReading();
/** When the current unbroken run of failed balance lookups began. */
let balanceFailingSince: number | undefined;

/** The two owner-facing log lines, once per lookup. */
function reportBalance(result: Lookup, { clock, balanceAlertUsd, logger }: CreditCheckOptions): void {
  const creditLog = logger.child({ scope: 'credit' });
  if (!result.ok) {
    balanceFailingSince ??= clock();
    const failingForMs = clock() - balanceFailingSince;
    if (failingForMs >= BALANCE_UNREADABLE_MS) creditLog.warn({ lookupFailed: result.failure, failingForMs }, BALANCE_UNREADABLE_MESSAGE);
    return;
  }
  balanceFailingSince = undefined;
  if (result.usd !== null && result.usd < balanceAlertUsd) {
    creditLog.warn({ balanceUsd: Math.round(result.usd * 100) / 100, alertBelowUsd: balanceAlertUsd }, BALANCE_LOW_MESSAGE);
  }
}

function below(reading: Lookup, floorUsd: number): boolean {
  return reading.ok && reading.usd !== null && reading.usd < floorUsd;
}

export async function checkCredit(options: CreditCheckOptions): Promise<CreditCheckResult> {
  const { transport, clock, ttlMs, floorUsd, balanceFloorUsd } = options;
  const [limit, balance] = await Promise.all([
    keyLimit.read(() => lookup(() => transport.lookupKey(), parseLimitRemaining), clock, ttlMs),
    accountBalance.read(() => lookup(() => transport.lookupCredits(), parseBalance), clock, ttlMs, (result) => reportBalance(result, options)),
  ]);
  if (below(limit, floorUsd) || below(balance, balanceFloorUsd)) return { ok: false, reason: 'budget_exhausted' };
  return {
    ok: true,
    ...(limit.ok ? {} : { lookupFailed: limit.failure }),
    ...(balance.ok ? {} : { balanceLookupFailed: balance.failure }),
  };
}

/** The operator-credit step of every route's admission: `false` refuses `budget_exhausted`. A lookup
 *  that failed open is logged, naming which one. */
export async function creditAllows(options: CreditCheckOptions | undefined, route: string, requestLog: ServerLogger): Promise<boolean> {
  if (!options) return true;
  const credit = await checkCredit(options);
  if (!credit.ok) return false;
  const { lookupFailed, balanceLookupFailed } = credit;
  if (lookupFailed || balanceLookupFailed) {
    requestLog.warn({ lookupFailed, balanceLookupFailed, route }, 'operator credit lookup failed open');
  }
  return true;
}

/** Drops both cached readings and detaches any in-flight lookup, so the next `checkCredit` queries
 *  the provider even inside the TTL. Called on a provider `402`. */
export function invalidateCreditCache(): void {
  keyLimit.invalidate();
  accountBalance.invalidate();
}
