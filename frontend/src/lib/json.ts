/**
 * Readers for JSON whose shape is not guaranteed, such as a server's reply.
 * `Response.json()` gives `any`, which TypeScript lets the code use as any type
 * without a check. These read the data as `unknown` and check it before the code
 * relies on it, so a missing or changed field is caught where it is read.
 */

/** A JSON object whose fields are still to be checked. */
export type JsonObject = Record<string, unknown>;

/** The value as a JSON object, or undefined when it is not one (null, an array,
 *  a string or a number). */
export function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

/** The value when it is a string, else undefined. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The value when it is a number, else undefined. */
export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** A response's JSON body, as data whose shape is still to be checked. */
export async function readJson(r: Response): Promise<unknown> {
  const body: unknown = await r.json();
  return body;
}

type JsonType = 'string' | 'number' | 'boolean' | 'array' | 'object';

/** The JSON type a field of type V has. */
type JsonTypeOf<V> = V extends string
  ? 'string'
  : V extends number
    ? 'number'
    : V extends boolean
      ? 'boolean'
      : V extends readonly unknown[]
        ? 'array'
        : 'object';

/** Fields of T to check, each with the JSON type T gives it. */
type FieldTypes<T> = { [K in keyof T]?: JsonTypeOf<NonNullable<T[K]>> };

function jsonTypeOf(value: unknown): JsonType | null {
  if (Array.isArray(value)) return 'array';
  if (value === null) return null;
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'object'
    ? type
    : null;
}

/** The message of the error thrown for a reply that does not have the expected shape. */
export const UNREADABLE_REPLY = 'The server sent a reply that could not be read.';

/**
 * A reply as T, once checked: it must be a JSON object, and each field named in
 * `fields` must be present with the JSON type given. The fields named are those
 * the caller relies on; the others follow the server's schema and are not
 * checked one by one. Throws an Error with UNREADABLE_REPLY when the check fails.
 */
export function replyAs<T extends object>(body: unknown, fields: FieldTypes<T> = {}): T {
  const obj = asObject(body);
  if (!obj) throw new Error(UNREADABLE_REPLY);
  for (const [key, type] of Object.entries(fields)) {
    if (jsonTypeOf(obj[key]) !== type) throw new Error(UNREADABLE_REPLY);
  }
  return obj as T;
}

/** A response's JSON body, read and checked as in replyAs. */
export async function readReply<T extends object>(
  r: Response,
  fields: FieldTypes<T> = {},
): Promise<T> {
  return replyAs<T>(await readJson(r), fields);
}
