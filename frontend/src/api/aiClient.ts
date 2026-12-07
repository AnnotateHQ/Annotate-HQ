/**
 * The transport shared by the AI routes. They use fetch rather than the axios
 * client: their bodies are large base64 payloads, and several wait minutes for
 * an answer.
 */
import { bearer, sendWithSession } from './sessionFetch';
import { detailToText, errorCode, isUnreachableError, UNREACHABLE_MESSAGE } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';
import { asObject, asString } from '@/lib/json';
import { API_BASE_URL } from './base';

export const AI_BASE = `${API_BASE_URL}/ai`;

/** The headers of a request with a JSON body. */
export const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * Error from the AI service. `warming` is true for a 503 that means the
 * service is unreachable, starting or not loaded yet (the backend gateway
 * answers 503 for all of these), so callers can show "starting up" and retry
 * rather than fail, which is what an on-demand GPU deployment needs.
 *
 * `busy` is the 503 that is not a start-up: the service is up with its model
 * loaded and has no memory free for another request (or the backend has no
 * database connection free), so waiting for a start-up would not help.
 *
 * `serverCode` is the code the server gave with its message
 * (lib/errorCodes.ts), which errorCode reads.
 */
export class AIServiceError extends Error {
  status: number;
  warming: boolean;
  busy: boolean;
  serverCode: string | undefined;
  constructor(message: string, status: number, serverCode?: string) {
    super(message);
    this.name = 'AIServiceError';
    this.status = status;
    this.serverCode = serverCode;
    this.busy =
      status === 503 && (serverCode === ErrorCode.AI_BUSY || serverCode === ErrorCode.SERVER_BUSY);
    this.warming = status === 503 && !this.busy;
  }
}

/** Whether a request was refused because the fine-tuned model it named has
 *  been deleted (while the editor was open, on the Labels page or in another
 *  tab), so the label's model pairing has to be fetched again. */
export function isMissingFinetuneModel(err: unknown): boolean {
  return (
    err instanceof AIServiceError &&
    err.status === 404 &&
    errorCode(err) === ErrorCode.MODEL_NOT_FOUND
  );
}

/**
 * fetch for the AI routes. It adds the session's token and renews it as for
 * every other request (api/sessionFetch.ts), and sets a timeout on each attempt
 * (30 s unless the endpoint needs longer). Plain fetch has no timeout, and a
 * few requests left open by a stuck AI service would use up all the browser's
 * connections to the site. The timeout is the request's only signal, so `init`
 * takes none.
 */
export async function aiFetch(
  url: string,
  init: Omit<RequestInit, 'signal'> = {},
  timeoutMs = 30_000,
): Promise<Response> {
  return sendWithSession(async (token) => {
    try {
      return await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), ...bearer(token) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw readableFetchFailure(err);
    }
  });
}

/** Turns a request that got no response into an error a user can read,
 *  instead of the browser's "Failed to fetch" or "signal timed out". */
function readableFetchFailure(err: unknown): unknown {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new Error('The server took too long to answer. Try again in a moment.');
  }
  return isUnreachableError(err) ? new Error(UNREACHABLE_MESSAGE) : err;
}

/**
 * The error for a non-OK response, with its status and the code the server
 * gave. Its message is `fallback`, followed by the JSON body's `detail` or
 * `error`, else the raw text a proxy sent, else the status.
 */
export async function aiError(r: Response, fallback: string): Promise<AIServiceError> {
  const { message, code } = await readError(r, fallback);
  return new AIServiceError(message, r.status, code);
}

async function readError(
  r: Response,
  fallback: string,
): Promise<{ message: string; code?: string }> {
  // The body is read once, as text, then parsed: json() consumes the body
  // even when parsing fails, so a text() fallback after it could never run.
  let raw: string;
  try {
    raw = await r.text();
  } catch {
    return { message: `${fallback} (HTTP ${r.status})` };
  }
  try {
    const body: unknown = JSON.parse(raw);
    const fields = asObject(body);
    // A validation error's detail is a list of objects, converted to text.
    const msg = detailToText(fields?.detail) ?? asString(fields?.error) ?? JSON.stringify(body);
    const code = asString(fields?.code);
    return { message: `${fallback}: ${msg}`, ...(code ? { code } : {}) };
  } catch {
    const text = raw.trim();
    // A proxy's own error page (such as nginx's "502 Bad Gateway") is reported
    // as a sentence instead of as HTML.
    if (/^<(!doctype|html|head|body)\b/i.test(text))
      return { message: `${fallback}: ${pageSentence(r.status)}` };
    return {
      message: text ? `${fallback}: ${text.slice(0, 300)}` : `${fallback} (HTTP ${r.status})`,
    };
  }
}

/** What an HTML error page received instead of a response means, as a sentence. */
function pageSentence(status: number): string {
  if (status === 413) return 'This request is too large for the server.';
  if (status === 502 || status === 503 || status === 504) {
    return 'The server is restarting or busy. Try again in a moment.';
  }
  return `The server answered with an error (HTTP ${status}). Try again in a moment.`;
}

/** Seconds to wait before retrying a "busy" 503, from its Retry-After header
 *  (set by the backend gateway and nginx), or null when the 503 is not a
 *  "busy" one. */
function busyRetrySeconds(r: Response): number | null {
  const secs = Number(r.headers.get('Retry-After'));
  return Number.isFinite(secs) && secs > 0 ? secs : null;
}

/**
 * Sends a request, waiting and retrying up to `attempts` times while the
 * service answers "busy, retry", instead of failing.
 *
 * The AI service accepts work only while it has memory to spare, and beyond
 * that answers 503 with a Retry-After header. This is a temporary refusal,
 * which a short wait turns into a slower answer instead of an error the user
 * would have to retry by hand. Any other failure, and a 503 without the header
 * (the service is down rather than busy), is returned at once.
 */
export async function sendWaitingOutBusy(
  send: () => Promise<Response>,
  attempts: number,
): Promise<Response> {
  let r = await send();
  for (let attempt = 0; !r.ok && r.status === 503 && attempt < attempts; attempt++) {
    const retryAfter = busyRetrySeconds(r);
    if (!retryAfter) break;
    await new Promise((res) => setTimeout(res, retryAfter * 1000));
    r = await send();
  }
  return r;
}
