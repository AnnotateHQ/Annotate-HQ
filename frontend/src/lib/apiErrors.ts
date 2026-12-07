/**
 * Helpers for a failed request: its HTTP status, the server's reason and code,
 * whether the server answered at all, and the message to show the user.
 */
import { ErrorCode } from './errorCodes';
import { emailRefusalText, isEmailCode } from './fieldChecks';

/** The HTTP status of a failed request's response, or undefined when there was
 *  no response (or the error did not come from a request). */
export function httpStatus(err: unknown): number | undefined {
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/** The `detail` of a failed request's JSON response, as the server sent it. */
export function serverDetail(err: unknown): unknown {
  return (err as { response?: { data?: { detail?: unknown } | null } } | null)?.response?.data
    ?.detail;
}

/**
 * The code the server put next to its message (lib/errorCodes.ts), or
 * undefined when it gave none. The app decides what to do from this code,
 * never from the message, whose words may change. Reads a failed request's
 * JSON response, or the code an error of the AI routes (AIServiceError) keeps.
 */
export function errorCode(err: unknown): string | undefined {
  const sent = (err as { response?: { data?: { code?: unknown } | null } } | null)?.response?.data
    ?.code;
  if (typeof sent === 'string') return sent;
  const kept = (err as { serverCode?: unknown } | null)?.serverCode;
  return typeof kept === 'string' ? kept : undefined;
}

const GONE: ReadonlySet<string> = new Set([
  ErrorCode.ORGANIZATION_NOT_FOUND,
  ErrorCode.WORKSPACE_NOT_FOUND,
  ErrorCode.DATASET_NOT_FOUND,
]);

/** Whether a code says that an organization, or one of its workspaces or
 *  datasets, does not exist (deleted elsewhere while its pages are open). */
export function isGoneCode(code: string | undefined): boolean {
  return code !== undefined && GONE.has(code);
}

/**
 * Whether a request was refused because the session ended or expired: a 401
 * to a request sent with a session token, or one whose code says so. A wrong
 * password at sign-in is also a 401, but that request is sent without a
 * session, so it is not one of these.
 */
export function isSessionRefusal(err: unknown): boolean {
  if (httpStatus(err) !== 401) return false;
  const sentWithSession = !!(err as { config?: { headers?: { Authorization?: unknown } } } | null)
    ?.config?.headers?.Authorization;
  return sentWithSession || errorCode(err) === ErrorCode.NOT_AUTHENTICATED;
}

/**
 * Whether a request failed without any response at all: the connection
 * dropped, the browser is offline, or nothing is listening. Such a failure
 * tells nothing about the requested item, so it must never be shown as "does
 * not exist". The pages say instead that the server could not be reached and
 * offer to try again.
 *
 * A timeout does not count (the server was reached but was slow), and neither
 * does a request this app cancelled itself.
 */
export function isUnreachableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { isAxiosError?: boolean; response?: unknown; code?: string; message?: unknown };
  if (e.isAxiosError) {
    return (
      !e.response &&
      e.code !== 'ECONNABORTED' &&
      e.code !== 'ETIMEDOUT' &&
      e.code !== 'ERR_CANCELED'
    );
  }
  // fetch() rejects with a TypeError when there is no answer, worded by each
  // browser in its own way ("Failed to fetch", "NetworkError when attempting
  // to fetch resource", "Load failed").
  return (
    err instanceof TypeError &&
    typeof e.message === 'string' &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(e.message)
  );
}

/** The message a page shows when the server could not be reached. */
export const UNREACHABLE_MESSAGE =
  'The server could not be reached. Check your connection, then try again.';

/** Why something could not be opened. */
export type LoadProblem = 'not-found' | 'forbidden' | 'unreachable' | 'busy' | 'failed';

/**
 * Classifies an error from loading something. Only an HTTP error response can
 * mean that the item is missing. No response at all means the server is out
 * of reach, and the item may be perfectly fine.
 */
export function loadProblemOf(err: unknown): LoadProblem {
  const status = httpStatus(err);
  if (status === undefined) return 'unreachable';
  if (status === 403) return 'forbidden';
  // Too many requests at once: nothing is broken, and a retry shortly works.
  if (status === 429) return 'busy';
  // 400 and 422 mean the address has a malformed id, so it cannot name any item.
  if (status === 404 || status === 400 || status === 422) return 'not-found';
  return 'failed';
}

/**
 * Whether an API error means "you cannot open this": it does not exist (404),
 * it is not yours (403), or the address does not even name one (400, 422 for
 * a malformed id). The server deliberately does not reveal which, and the
 * pages treat the three alike rather than as an empty result.
 */
export function isNotFoundError(err: unknown): boolean {
  const problem = loadProblemOf(err);
  return problem === 'not-found' || problem === 'forbidden';
}

/** Readable field names, for fields where replacing underscores with spaces
 *  is not enough. */
const FIELD_NAMES: Record<string, string> = {
  full_name: 'Name',
  admin_password: 'Your password',
  q: 'The search',
};

/** Text fields. A length error on one of them is reported in characters,
 *  whatever pydantic's error type. Pydantic checks an optional name as a
 *  sequence and reports its length error as too_short or too_long (in items)
 *  instead of string_too_short or string_too_long. */
const TEXT_FIELDS = new Set(['name', 'full_name', 'description', 'title', 'comment', 'text', 'q']);

/** The last named part of a validation error's `loc`, such as 'email' in
 *  ['body', 'email'] or 'frame_number' in ['body', 0, 'frame_number']. */
function fieldKey(loc: unknown): string | null {
  if (!Array.isArray(loc)) return null;
  for (let i = loc.length - 1; i >= 0; i--) {
    const part: unknown = loc[i];
    if (typeof part !== 'string') continue;
    // Skip the parts that give where the value was sent rather than which field
    // it is, and pydantic's markers for a type it tried ('list[...]',
    // 'function-after[...]').
    if (/^(body|query|path|header|cookie)$/.test(part) || /[[\]]/.test(part)) continue;
    return part;
  }
  return null;
}

/** The field a validation error is about, as a readable label. */
function fieldLabel(loc: unknown): string | null {
  const key = fieldKey(loc);
  if (key === null) return null;
  const name = FIELD_NAMES[key] ?? key.replace(/_/g, ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
const upperFirst = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * Turns one entry of a validation error (422) into a sentence that names the
 * field and tells the user what to enter, instead of pydantic's own wording
 * ("String should match pattern ..."), which does neither. The server's
 * response gives the error type, the field and that wording, but not the
 * limit as a separate value, so the limit is parsed from the wording.
 */
function validationErrorToText(entry: {
  type?: unknown;
  loc?: unknown;
  msg?: unknown;
  code?: unknown;
}): string {
  // An email address the server refused comes with a code saying why.
  if (isEmailCode(entry.code)) return emailRefusalText(entry.code);
  const sentType = typeof entry.type === 'string' ? entry.type : '';
  const key = fieldKey(entry.loc);
  const isText = TEXT_FIELDS.has(key ?? '');
  const type =
    isText && (sentType === 'too_short' || sentType === 'too_long')
      ? `string_${sentType}`
      : sentType;
  const msg = typeof entry.msg === 'string' ? entry.msg : '';
  const field = fieldLabel(entry.loc);
  const n = msg.match(/-?\d+(?:\.\d+)?/)?.[0];

  if (key === 'slug' && type === 'string_pattern_mismatch')
    return `${field ?? 'The slug'} can use only lower-case letters, digits and single hyphens (like "my-team").`;
  if (field) {
    switch (type) {
      case 'missing':
        return `${field} is required.`;
      case 'string_too_short':
        return n === '1'
          ? `${field} cannot be empty.`
          : `${field} must be at least ${n} characters.`;
      case 'string_too_long':
        return `${field} can be at most ${n} characters.`;
      case 'too_short':
        return `${field} needs at least ${n} item${n === '1' ? '' : 's'}.`;
      case 'too_long':
        return `${field} can have at most ${n} items.`;
      case 'greater_than_equal':
        return `${field} must be ${n} or more.`;
      case 'less_than_equal':
        return `${field} must be ${n} or less.`;
      case 'greater_than':
        return `${field} must be more than ${n}.`;
      case 'less_than':
        return `${field} must be less than ${n}.`;
      case 'int_type':
      case 'int_parsing':
      case 'int_from_float':
        return `${field} must be a whole number.`;
      case 'float_type':
      case 'float_parsing':
        return `${field} must be a number.`;
      case 'finite_number':
        return `${field} must be a finite number.`;
      case 'bool_type':
      case 'bool_parsing':
        return `${field} must be true or false.`;
      case 'uuid_type':
      case 'uuid_parsing':
        return `${field} is not a valid id.`;
      case 'string_type':
        return `${field} must be text.`;
      case 'string_pattern_mismatch':
        return `${field} is not in the expected format.`;
    }
  }
  // A custom check on the server (a ValueError) is already worded for users
  // once pydantic's prefix is removed.
  const own = msg.replace(/^(Value|Assertion) error,\s*/, '');
  if (field && own === msg) return `${field}: ${lowerFirst(msg)}`;
  return upperFirst(own);
}

/**
 * The server's `detail` as text. It is a string for an ordinary error, but a
 * validation error (422) sends a LIST of objects, one per bad field. React
 * cannot render that list, and rendering it as it is would replace the whole
 * app, unsaved work included, with the error page.
 */
export function detailToText(detail: unknown): string | undefined {
  if (typeof detail === 'string') return detail || undefined;
  if (Array.isArray(detail)) {
    // When a body can have one of two shapes, pydantic reports errors against
    // both. The errors for the list shape ("Input should be a valid list")
    // are left out.
    const isOtherShape = (d: unknown) => {
      const loc = (d as { loc?: unknown })?.loc;
      return Array.isArray(loc) && typeof loc[1] === 'string' && loc[1].startsWith('list[');
    };
    const relevant = detail.filter((d) => !isOtherShape(d));
    const parts = (relevant.length > 0 ? relevant : detail).map((d) =>
      d && typeof d === 'object' && typeof (d as { msg?: unknown }).msg === 'string'
        ? validationErrorToText(
            d as { type?: unknown; loc?: unknown; msg?: unknown; code?: unknown },
          )
        : typeof d === 'string'
          ? d
          : JSON.stringify(d),
    );
    // The same error repeated for every item of a list (a save of fifty
    // shapes) is shown once.
    const sentences = [...new Set(parts.filter(Boolean))].map((p) =>
      /[.!?)]$/.test(p) ? p : `${p}.`,
    );
    return sentences.join(' ') || undefined;
  }
  if (detail && typeof detail === 'object') return JSON.stringify(detail);
  return undefined;
}

/** The message for a request refused because the session ended or expired. */
const SESSION_NOT_RENEWED = 'Your session could not be renewed. Sign in again to continue.';

/** Extract a user-friendly message from an API error (axios or generic). */
export function extractErrorMessage(err: unknown, fallback = 'Something went wrong'): string {
  // No response at all gets a clear message instead of the browser's "Failed
  // to fetch" or axios's "Network Error".
  if (isUnreachableError(err)) return UNREACHABLE_MESSAGE;
  if (err && typeof err === 'object') {
    const status = httpStatus(err);
    const message = (err as { message?: unknown }).message;
    let msg: string | undefined;
    const detail = detailToText(serverDetail(err));
    // The server's various messages for a session it does not accept
    // ("Invalid or expired token", "Token invalidated by password change") are
    // replaced by one sentence. A wrong password at sign-in keeps its own.
    if (isSessionRefusal(err)) return SESSION_NOT_RENEWED;
    if (detail) msg = detail;
    else if (status === 0 || message === 'Network Error') return UNREACHABLE_MESSAGE;
    else if ((err as { code?: string }).code === 'ECONNABORTED')
      // Rather than axios's own "timeout of 34000ms exceeded".
      return 'The server took too long to answer. Try again in a moment.';
    else if (status === 429) return 'Too many requests. Please slow down.';
    else if (status === 414)
      // Rather than axios's "Request failed with status code 414".
      return 'That was too long for the server to take. Shorten it and try again.';
    else if (status !== undefined && status >= 500) return 'Server error. Please try again later.';
    else if (typeof message === 'string' && message) msg = message;
    // The limit leaves room for the server's longer error messages, which end
    // with what to do instead ("Deactivate it instead", "Use Reprocess…").
    if (msg) return msg.length > 320 ? msg.slice(0, 317) + '…' : msg;
  }
  return fallback;
}
