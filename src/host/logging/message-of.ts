/**
 * The one way a thrown value becomes text, for a log field or an error's message. Dependency-free,
 * so every host module can use it, the storage engine included.
 */

/** The most text one thrown value contributes. */
export const MESSAGE_CAP = 1_000;

function textOf(thrown: unknown): string {
  if (typeof thrown === 'string') return thrown;
  if (typeof thrown === 'number' || typeof thrown === 'boolean' || typeof thrown === 'bigint') return String(thrown);
  if (thrown === null) return 'null';
  if (typeof thrown !== 'object') return typeof thrown;
  try {
    // Before any JSON: an Error from another realm, or a native binding's plain object, is no
    // `instanceof Error`, and an Error's `message` is not enumerable, so its JSON is "{}".
    const { message } = thrown as { message?: unknown };
    if (typeof message === 'string') return message;
    return JSON.stringify(thrown) ?? typeof thrown;
  // eslint-disable-next-line no-restricted-syntax -- intentional: this renders a thrown value for a log line, so one with no JSON form (cyclic, holding a BigInt) reads as its type
  } catch {
    return typeof thrown;
  }
}

/** A thrown value of any shape as text: its string `message` when it has one, a string or other
 *  primitive as itself, any other object as JSON, else its type. Never "[object Object]", never
 *  throws, and never longer than `MESSAGE_CAP`. */
export function messageOf(thrown: unknown): string {
  const text = textOf(thrown);
  return text.length > MESSAGE_CAP ? `${text.slice(0, MESSAGE_CAP - 1)}…` : text;
}
