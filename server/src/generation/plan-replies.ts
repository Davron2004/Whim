/**
 * server/src/generation/plan-replies.ts — what the clarify and rewrite models wrote, read once into one
 * validated shape. A reply is untrusted data: nothing of it goes on to a person except the fields checked
 * here, and a reply that can't be read is never shown in place of an answer.
 *
 * Both models first take the request apart into "asks" (`prompts/index.ts#ASKS_RULE`). What follows from
 * that list is decided here and nowhere else (#125): whether anything is left once the impossible parts are
 * out, which limit or left-out row the person sees, and whether the reply is worth asking for again. The
 * routes only make the calls and send what this module settled on.
 */
import { ClarifyResponse, type ClarifyLimit, type PlanRow, type RewriteResponse } from '@whim/contract';
import { proposedNameFrom } from '../../../src/host/launcher/proposed-name';
import type { ServerLogger } from '../logger';
import { parseJsonBlock } from './json-block';

type Fields = Record<string, unknown>;

function fieldsOf(raw: unknown): Fields | undefined {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Fields) : undefined;
}

/** A string field trimmed, `''` for anything else. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A text without its case, spacing and punctuation, for comparing. */
function plainText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Whether two texts say the same words. One with no words in it is the same as nothing. */
function sameText(a: string, b: string): boolean {
  const words = plainText(a);
  return words.length > 0 && words === plainText(b);
}

// ─── The request, taken apart ────────────────────────────────────────────────

interface Ask {
  readonly ask: string;
  readonly can: boolean;
  /** The ask whose result this one works on, as the model named it; clarify only. */
  readonly feedsOn: string;
}

interface RequestParts {
  /** What is left once the impossible asks are out. `unknown`: the list is missing, or an ask in it
   *  can't be read and no other settles it. */
  readonly left: 'something' | 'nothing' | 'unknown';
  /** Whether an ask can't be done; `unknown` when the list doesn't say. */
  readonly impossible: 'some' | 'none' | 'unknown';
}

function readAsk(raw: unknown): Ask | undefined {
  const fields = fieldsOf(raw);
  const ask = textOf(fields?.ask);
  if (!fields || ask.length === 0 || typeof fields.can !== 'boolean') return undefined;
  return { ask, can: fields.can, feedsOn: textOf(fields.feedsOn) };
}

/** Whether `ask` can still be done with the impossible asks out: it can, and nothing it works on, however many
 *  steps back, is an ask that can't ("chart the totals" of receipts nobody can scan). `feedsOn` counts only when
 *  it names another ask in the list, so "none", or an ask naming itself, is no reason to refuse. */
function survives(ask: Ask, asks: readonly Ask[], passed: readonly Ask[] = []): boolean {
  if (!ask.can) return false;
  const source = asks.find((other) => sameText(other.ask, ask.feedsOn));
  return source === undefined || source === ask || passed.includes(source) || survives(source, asks, [...passed, ask]);
}

function readAsks(raw: unknown): RequestParts {
  const listed: readonly unknown[] = Array.isArray(raw) ? raw : [];
  const asks = listed.map(readAsk).filter((ask) => ask !== undefined);
  const allRead = asks.length > 0 && asks.length === listed.length;

  const settled = allRead ? 'nothing' : 'unknown';
  const noneFound = allRead ? 'none' : 'unknown';
  return {
    left: asks.some((ask) => survives(ask, asks)) ? 'something' : settled,
    impossible: asks.some((ask) => !ask.can) ? 'some' : noneFound,
  };
}

// ─── Clarify ─────────────────────────────────────────────────────────────────

/** What a clarify reply comes to. `nothing-left`: nothing the person asked for can be made, and the reply has
 *  no usable limit to say so with. */
export type ClarifyReading = { readonly kind: 'answer'; readonly response: ClarifyResponse } | { readonly kind: 'nothing-left' } | { readonly kind: 'unusable' };

/** The longest `limit.reason` or `limit.alternative` clarify returns, in characters after trimming. */
const LIMIT_FIELD_MAX_CHARS = 200;

function limitField(value: unknown): string | undefined {
  const text = textOf(value);
  return text.length > 0 && text.length <= LIMIT_FIELD_MAX_CHARS ? text : undefined;
}

/** A limit field's length after trimming, or `null` when it is not a string. */
function limitFieldLength(value: unknown): number | null {
  return typeof value === 'string' ? value.trim().length : null;
}

/** The model's `limit` (beta-1 D9), when both fields are usable. Anything else is no limit. A limit
 *  the model did write (anything but absent or `null`) that is unusable is logged by its field
 *  lengths, never its text, so a dropped "can't build" answer is visible. */
function shapeLimit(raw: unknown, log: ServerLogger): ClarifyLimit | undefined {
  if (raw === undefined || raw === null) return undefined;
  const fields = fieldsOf(raw) ?? {};
  const reason = limitField(fields.reason);
  const alternative = limitField(fields.alternative);
  if (reason !== undefined && alternative !== undefined) return { reason, alternative };
  log.info(
    { reasonLength: limitFieldLength(fields.reason), alternativeLength: limitFieldLength(fields.alternative) },
    'clarify limit dropped, unusable',
  );
  return undefined;
}

/** How a model writes "nothing" where it was asked for `null`, as `plainText` reads it. */
const NO_NEED: ReadonlySet<string> = new Set(['', 'none', 'null', 'nothing', 'no', 'n a', 'na', 'false']);

/** Whether a question's `needs` names something an app can't do. */
function namesANeed(value: unknown): boolean {
  return !NO_NEED.has(plainText(textOf(value)));
}

/**
 * The questions as the contract has them. Defensive normalization only, never fabrication: a question past
 * the third is dropped, as is one with no options. A question the model gives no answer mode is
 * single-select with no typed answer (`select: 'one'`, `other: false`), the mode every question had before
 * the model could choose one. A question that `needs` something an app can't do (a reminder, sharing) is
 * dropped, so nobody is asked to choose what they can't have.
 */
function shapeQuestions(raw: readonly unknown[], log: ServerLogger): ClarifyResponse['questions'] {
  const written = raw.map(fieldsOf).filter((q) => q !== undefined);
  const possible = written.filter((q) => !namesANeed(q.needs));
  if (possible.length < written.length) {
    log.info({ droppedQuestions: written.length - possible.length }, 'clarify questions dropped, they need what an app cannot do');
  }
  return possible
    .map((q, index) => ({
      id: textOf(q.id) || `q${index + 1}`,
      question: textOf(q.question),
      options: (Array.isArray(q.options) ? q.options : []).map(textOf).filter((option) => option.length > 0),
      select: q.select === 'many' ? ('many' as const) : ('one' as const),
      other: q.other === true,
    }))
    .filter((q) => q.question.length > 0 && q.options.length > 0)
    .slice(0, 3);
}

/**
 * The model writes a `limit` for any part an app can't do, so it counts only when nothing else is left
 * (`readAsks`). Then it wins: it is returned with no questions, and questions the model sent beside it are
 * dropped and logged, since the contract refuses the pair. When nothing is left and the limit is missing or
 * unusable, the questions are no answer either: they would lead on to a plan for something nobody asked for.
 * A reply whose asks can't be read goes by its limit, then by its questions. The body never carries
 * `limit: null`: the contract's `limit` is optional, never null.
 */
export function readClarifyReply(text: string, log: ServerLogger): ClarifyReading {
  const reply = fieldsOf(parseJsonBlock(text));
  if (!reply) return { kind: 'unusable' };
  const { left } = readAsks(reply.asks);
  const { questions } = reply;

  const limit = left === 'something' ? undefined : shapeLimit(reply.limit, log);
  if (limit !== undefined) {
    if (Array.isArray(questions) && questions.length > 0) log.info({ droppedQuestions: questions.length }, 'clarify limit kept, questions dropped');
    return { kind: 'answer', response: { questions: [], limit } };
  }
  if (left === 'nothing') {
    log.info({}, 'clarify found nothing an app can do, with no usable limit');
    return { kind: 'nothing-left' };
  }
  if (!Array.isArray(questions)) return { kind: 'unusable' };
  const response = ClarifyResponse.safeParse({ questions: shapeQuestions(questions, log) });
  return response.success ? { kind: 'answer', response: response.data } : { kind: 'unusable' };
}

// ─── Rewrite ─────────────────────────────────────────────────────────────────

/** What a rewrite reply comes to. A `plan` can be shown; `complete` says it has its rows, and the left-out one
 *  if an ask can't be done, so there is nothing to ask again for. `nothing-left`: nothing the person asked for
 *  can be made. */
export type RewriteReading =
  | { readonly kind: 'plan'; readonly response: RewriteResponse; readonly complete: boolean }
  | { readonly kind: 'nothing-left' }
  | { readonly kind: 'unusable' };

/** A plan row as the model wrote it, or `undefined` unless both fields are non-empty strings. */
function planRow(raw: unknown): PlanRow | undefined {
  const fields = fieldsOf(raw);
  const row = { label: textOf(fields?.label), text: textOf(fields?.text) };
  return row.label.length > 0 && row.text.length > 0 ? row : undefined;
}

/** The row that says what the app won't do: the model's `leftOut`, unless its own asks say everything can be
 *  done. An ask that can't be done and no row for it is logged. */
function leftOutRow(raw: unknown, impossible: RequestParts['impossible'], log: ServerLogger): PlanRow | undefined {
  const row = planRow(raw);
  if (row === undefined) {
    if (impossible === 'some') log.info({}, 'rewrite names no left-out row for what an app cannot do');
    return undefined;
  }
  if (impossible === 'none') {
    log.info({}, 'rewrite left-out row dropped, nothing is left out');
    return undefined;
  }
  return { ...row, leftOut: true };
}

/**
 * The model is asked for `{ asks, leftOut, rewrittenPrompt, name, plan: [{label, text}] }` (design D10),
 * without the `name` for a change. A name that can't be used is left out (`proposedNameFrom`): no reply is
 * asked for again over its name.
 *
 * A request with nothing left gets no plan, whatever the model wrote beside its asks: asked for live weather or
 * the kids on a map it lists the ask as impossible and still plans it.
 *
 * What the app won't do is always the last row, marked `leftOut` so the device lets nobody edit it into a
 * promise. A copy of it among the plan's rows is taken out. With no other row left the rewritten prompt is
 * the one before it, unlabelled, as the device draws a reply with no plan.
 */
export function readRewriteReply(text: string, log: ServerLogger): RewriteReading {
  const reply = fieldsOf(parseJsonBlock(text));
  if (!reply) return { kind: 'unusable' };
  const { left, impossible } = readAsks(reply.asks);
  if (left === 'nothing') return { kind: 'nothing-left' };

  const leftOut = leftOutRow(reply.leftOut, impossible, log);
  const rewrittenPrompt = textOf(reply.rewrittenPrompt);
  if (rewrittenPrompt.length === 0) {
    // Asks that can't be read, but something is left out and nothing is written: the request was emptied.
    const emptied = left === 'unknown' && (impossible === 'some' || leftOut !== undefined);
    return { kind: emptied ? 'nothing-left' : 'unusable' };
  }

  const written = (Array.isArray(reply.plan) ? reply.plan : []).map(planRow).filter((row) => row !== undefined);
  const rows = leftOut === undefined ? written : written.filter((row) => !sameText(row.label, leftOut.label) && !sameText(row.text, leftOut.text));
  const plan = leftOut === undefined ? rows : [...(rows.length > 0 ? rows : [{ label: '', text: rewrittenPrompt }]), leftOut];

  const name = proposedNameFrom(reply.name);
  return {
    kind: 'plan',
    response: { rewrittenPrompt, ...(name === undefined ? {} : { name }), ...(plan.length > 0 ? { plan } : {}) },
    complete: rows.length > 0 && !(impossible === 'some' && leftOut === undefined),
  };
}
