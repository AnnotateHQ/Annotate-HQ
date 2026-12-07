/**
 * Checks a form runs before sending, so that a mistake is explained in plain
 * words next to the field instead of coming back as the server's validation
 * text ("String should match pattern '^[a-z0-9]+(?:-[a-z0-9]+)*$'", "value is
 * not a valid email address: ..."). The server still decides: these checks
 * mirror its rules (backend/src/schemas), they do not replace them.
 */
import { ErrorCode } from './errorCodes';

/** The longest password the server accepts, on every form that takes one. */
export const PASSWORD_MAX_LENGTH = 128;

/** The shortest new password the server accepts. */
export const PASSWORD_MIN_LENGTH = 12;

export const PASSWORD_TOO_LONG = `Passwords are at most ${PASSWORD_MAX_LENGTH} characters.`;

/** The longest text the server accepts in each field. The input stops at this
 *  length, so the save is not refused after it is sent. */
export const MAX_LENGTH = {
  personName: 200,
  organizationName: 200,
  workspaceName: 200,
  datasetName: 300,
  datasetDescription: 2000,
  sampleName: 300,
  labelName: 100,
  labelDescription: 500,
  modelDescription: 500,
} as const;

const EMAIL_PROBLEM = 'Enter a full email address, like name@example.com.';
const EMAIL_DOUBLE_DOT = 'An email address cannot have two dots in a row.';
const EMAIL_EDGE_DOT = 'The part before the @ cannot start or end with a dot.';
const EMAIL_RESERVED =
  'This domain cannot receive mail: it is kept for tests and private networks. Use an address that does.';
const EMAIL_TOO_LONG = 'This email address is too long: it can have at most 254 characters.';

/** Domains reserved for tests and private networks, which cannot receive mail
 *  (the same list as the server's email check). */
const RESERVED_DOMAIN = /\.(arpa|invalid|local|localhost|onion|test)$/i;

/**
 * What is wrong with an email address, or null when it looks valid: a name, an
 * @, and a domain with a dot in it. The browser's own check accepts "a@b",
 * which the server refuses. The server's other refusals that are easy to
 * detect are also checked here, each with its own message rather than
 * "Enter a full email address" for all of them.
 */
export function emailProblem(email: string): string | null {
  const address = email.trim();
  if (address.includes('..') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    return EMAIL_DOUBLE_DOT;
  }
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(address)) return EMAIL_PROBLEM;
  if (/^\.|\.@/.test(address)) return EMAIL_EDGE_DOT;
  if (address.length > 254) return EMAIL_TOO_LONG;
  if (RESERVED_DOMAIN.test(address)) return EMAIL_RESERVED;
  return null;
}

/** The message for each code the server gives an email address it refuses. */
const EMAIL_REFUSALS = {
  [ErrorCode.EMAIL_DOUBLE_DOT]: EMAIL_DOUBLE_DOT,
  [ErrorCode.EMAIL_EDGE_DOT]: EMAIL_EDGE_DOT,
  [ErrorCode.EMAIL_RESERVED]: EMAIL_RESERVED,
  [ErrorCode.EMAIL_TOO_LONG]: EMAIL_TOO_LONG,
  [ErrorCode.EMAIL_INVALID]: EMAIL_PROBLEM,
} as const;

type EmailCode = keyof typeof EMAIL_REFUSALS;

/** Whether a validation entry's code is one the server gives an email address. */
export function isEmailCode(code: unknown): code is EmailCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(EMAIL_REFUSALS, code);
}

/**
 * The server's refusal of an email address, from its code, in the words this
 * app uses. Each kind of refusal gets its own message, because a..b@example.com
 * or an address on a reserved domain is a full address, and "Enter a full
 * email address" would not explain the problem.
 */
export function emailRefusalText(code: EmailCode): string {
  return EMAIL_REFUSALS[code];
}

/**
 * Removes any lone half of a UTF-16 surrogate pair from the text. A lone half
 * cannot be put in a URL (encodeURIComponent throws "URI malformed"), so a
 * search containing one could never be sent.
 */
export function withoutLoneSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '',
  );
}

/** Whether two spellings are the same address: the server stores emails
 *  trimmed and in lower case, so "Ann@Example.com" is no change. */
export function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * A slug suggested from a name: lower case, with accents removed from the
 * letters they sit on ("Ünïcödé façade" gives "unicode-facade"), and any run
 * of other characters replaced by a single hyphen. Removing only the accents,
 * not the whole letter, keeps the name readable ("n-c-d-fa-ade" otherwise).
 */
export function slugify(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

/** What is wrong with a slug, or null when the server will accept it. */
export function slugProblem(slug: string): string | null {
  if (slug === '') return null; // the Create button stays disabled until there is a slug
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
  return 'A slug can use only lower-case letters, digits and single hyphens, with no hyphen at either end (like "my-team").';
}
