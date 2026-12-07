import { describe, it, expect } from 'vitest';
import {
  errorCode,
  extractErrorMessage,
  httpStatus,
  isGoneCode,
  isNotFoundError,
  loadProblemOf,
  serverDetail,
} from './apiErrors';

describe('extractErrorMessage', () => {
  it('prefers the API detail field', () => {
    const err = { response: { data: { detail: 'Sample not found' }, status: 404 } };
    expect(extractErrorMessage(err)).toBe('Sample not found');
  });

  it('maps rate limiting and server errors to friendly text', () => {
    expect(extractErrorMessage({ response: { status: 429 } })).toMatch(/Too many requests/);
    expect(extractErrorMessage({ response: { status: 500 } })).toMatch(/Server error/);
  });

  // After a failed renewal, a 401 shows one plain sentence rather than the
  // server's wording ("Invalid or expired token" and others).
  it('reports any 401 on a request sent with a session as the session ending', () => {
    expect(
      extractErrorMessage({
        response: { status: 401, data: { detail: 'Your sign-in is no longer valid.' } },
        config: { headers: { Authorization: 'Bearer x' } },
      }),
    ).toBe('Your session could not be renewed. Sign in again to continue.');
  });

  it('explains an ended session in plain words and keeps the wrong-password message', () => {
    for (const detail of ['Invalid or expired token', 'Token invalidated by password change']) {
      expect(
        extractErrorMessage({
          response: { status: 401, data: { detail, code: 'not_authenticated' } },
        }),
      ).toBe('Your session could not be renewed. Sign in again to continue.');
    }
    // A request sent with the session's token is a session refusal whatever it says.
    expect(
      extractErrorMessage({
        config: { headers: { Authorization: 'Bearer t' } },
        response: { status: 401, data: { detail: 'User not found or inactive' } },
      }),
    ).toBe('Your session could not be renewed. Sign in again to continue.');
    expect(
      extractErrorMessage({
        response: { status: 401, data: { detail: 'Invalid email or password' } },
      }),
    ).toBe('Invalid email or password');
    // The code decides, not the words.
    expect(
      extractErrorMessage({ response: { status: 401, data: { detail: 'Token rejected' } } }),
    ).toBe('Token rejected');
  });

  it('reads the code a refusal gives, or the one an AI error keeps', () => {
    expect(
      errorCode({ response: { status: 403, data: { detail: 'x', code: 'not_member' } } }),
    ).toBe('not_member');
    expect(errorCode({ serverCode: 'ai_busy' })).toBe('ai_busy');
    expect(errorCode({ response: { status: 403, data: { detail: 'x' } } })).toBeUndefined();
    expect(errorCode({ response: { status: 403, data: { code: 7 } } })).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode(new Error('x'))).toBeUndefined();
  });

  it('knows the codes of an organization, workspace or dataset that is gone', () => {
    for (const code of ['organization_not_found', 'workspace_not_found', 'dataset_not_found']) {
      expect(isGoneCode(code)).toBe(true);
    }
    expect(isGoneCode('model_not_found')).toBe(false);
    expect(isGoneCode(undefined)).toBe(false);
  });

  // Axios's own message for a 414 is "Request failed with status code 414".
  it('explains in plain words that a request was too long for the server', () => {
    expect(
      extractErrorMessage({
        response: { status: 414 },
        message: 'Request failed with status code 414',
      }),
    ).toBe('That was too long for the server to take. Shorten it and try again.');
  });

  it('truncates very long messages so toasts stay readable', () => {
    const err = { message: 'x'.repeat(600) };
    expect(extractErrorMessage(err).length).toBeLessThanOrEqual(320);
  });

  it('falls back for unrecognized shapes', () => {
    expect(extractErrorMessage(undefined, 'fallback text')).toBe('fallback text');
    expect(extractErrorMessage(42)).toBe('Something went wrong');
  });

  it('turns a validation error (a LIST of objects) into text', () => {
    // FastAPI's 422 detail is an array, one entry per bad field. React cannot
    // render an object as a child, so passing the array through unchanged
    // would replace the whole app with the error page and lose unsaved
    // annotation work.
    const err = {
      response: {
        status: 422,
        data: {
          detail: [
            { type: 'finite_number', loc: ['body', 0, 'geometry'], msg: 'Input should be finite' },
            {
              type: 'int_type',
              loc: ['body', 0, 'frame_number'],
              msg: 'Input should be an integer',
            },
          ],
        },
      },
    };
    const msg = extractErrorMessage(err);
    expect(typeof msg).toBe('string');
    expect(msg).toBe('Geometry must be a finite number. Frame number must be a whole number.');
  });

  // Pydantic's own wording does not name the field, so each error becomes a
  // sentence that does.
  it.each([
    [
      {
        type: 'string_pattern_mismatch',
        loc: ['body', 'slug'],
        msg: "String should match pattern '^[a-z0-9]+(?:-[a-z0-9]+)*$'",
      },
      'Slug can use only lower-case letters, digits and single hyphens (like "my-team").',
    ],
    [
      {
        type: 'value_error',
        loc: ['body', 'email'],
        msg: 'value is not a valid email address: The part after the @-sign is not valid. It should have a period.',
        code: 'email_invalid',
      },
      'Enter a full email address, like name@example.com.',
    ],
    [
      {
        type: 'value_error',
        loc: ['body', 'email'],
        msg: 'value is not a valid email address: An email address cannot have two periods in a row.',
        code: 'email_double_dot',
      },
      'An email address cannot have two dots in a row.',
    ],
    // The code decides, not the words.
    [
      { type: 'value_error', loc: ['body', 'email'], msg: 'reworded', code: 'email_reserved' },
      'This domain cannot receive mail: it is kept for tests and private networks. Use an address that does.',
    ],
    [
      {
        type: 'string_pattern_mismatch',
        loc: ['body', 'code'],
        msg: "String should match pattern '^[a-z0-9]+(?:-[a-z0-9]+)*$'",
      },
      'Code is not in the expected format.',
    ],
    [
      {
        type: 'string_too_long',
        loc: ['body', 'password'],
        msg: 'String should have at most 128 characters',
      },
      'Password can be at most 128 characters.',
    ],
    [
      {
        type: 'string_too_short',
        loc: ['body', 'full_name'],
        msg: 'String should have at least 1 character',
      },
      'Name cannot be empty.',
    ],
    [
      { type: 'missing', loc: ['body', 'admin_password'], msg: 'Field required' },
      'Your password is required.',
    ],
    [
      { type: 'value_error', loc: ['body'], msg: 'Value error, end_frame must be >= start_frame' },
      'End_frame must be >= start_frame.',
    ],
    // A rename's optional name is checked as a sequence, so pydantic states
    // its limits in items. They are shown in characters.
    [
      {
        type: 'too_long',
        loc: ['body', 'name'],
        msg: 'Value should have at most 200 items after validation, not 201',
      },
      'Name can be at most 200 characters.',
    ],
    [
      {
        type: 'too_short',
        loc: ['body', 'full_name'],
        msg: 'Value should have at least 1 item after validation, not 0',
      },
      'Name cannot be empty.',
    ],
    [
      { type: 'too_long', loc: ['body', 'shapes'], msg: 'List should have at most 5 items' },
      'Shapes can have at most 5 items.',
    ],
    [
      {
        type: 'string_too_long',
        loc: ['query', 'q'],
        msg: 'String should have at most 320 characters',
      },
      'The search can be at most 320 characters.',
    ],
  ])('turns a validation error into a sentence naming the field (%#)', (entry, text) => {
    const err = { response: { status: 422, data: { detail: [entry] } } };
    expect(extractErrorMessage(err)).toBe(text);
  });

  it('shows an error repeated for every item of a list only once', () => {
    const entry = (i: number) => ({
      type: 'finite_number',
      loc: ['body', i, 'geometry'],
      msg: 'Input should be finite',
    });
    const err = { response: { status: 422, data: { detail: [entry(0), entry(1), entry(2)] } } };
    expect(extractErrorMessage(err)).toBe('Geometry must be a finite number.');
  });

  // Neither "Network Error" nor "Failed to fetch" tells the user what happened.
  it('reports that the server could not be reached when there was no response', () => {
    const axiosNoAnswer = { isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' };
    expect(extractErrorMessage(axiosNoAnswer)).toMatch(/^The server could not be reached/);
    expect(extractErrorMessage(new TypeError('Failed to fetch'))).toMatch(
      /^The server could not be reached/,
    );
    // A timeout is different: the server was reached but was slow.
    expect(
      extractErrorMessage({ isAxiosError: true, code: 'ECONNABORTED', message: 'timeout' }),
    ).toMatch(/took too long/);
  });

  it('always returns a string, whatever shape the detail has', () => {
    for (const detail of [{ code: 'x' }, ['plain', 'strings'], [1, null], 42, true]) {
      const msg = extractErrorMessage({ response: { status: 400, data: { detail } } }, 'fallback');
      expect(typeof msg).toBe('string');
      expect(msg.length).toBeGreaterThan(0);
    }
  });
});

describe('reading a failed request', () => {
  const answered = (status: number, detail?: unknown) => ({
    response: { status, data: { detail } },
  });

  it('returns the status and the detail sent, or undefined without a response', () => {
    expect(httpStatus(answered(409, 'Taken'))).toBe(409);
    expect(serverDetail(answered(409, 'Taken'))).toBe('Taken');
    expect(httpStatus(new Error('no answer'))).toBeUndefined();
    expect(serverDetail(null)).toBeUndefined();
    expect(httpStatus({ response: { status: '404' } })).toBeUndefined();
  });

  it('classifies load problems by status', () => {
    expect(loadProblemOf(answered(404))).toBe('not-found');
    expect(loadProblemOf(answered(422))).toBe('not-found');
    expect(loadProblemOf(answered(403))).toBe('forbidden');
    expect(loadProblemOf(answered(429))).toBe('busy');
    expect(loadProblemOf(answered(500))).toBe('failed');
    expect(loadProblemOf(new TypeError('Failed to fetch'))).toBe('unreachable');
  });

  it('treats "missing" and "not yours" alike as "cannot open"', () => {
    for (const status of [400, 403, 404, 422]) expect(isNotFoundError(answered(status))).toBe(true);
    for (const status of [401, 429, 500]) expect(isNotFoundError(answered(status))).toBe(false);
    expect(isNotFoundError(new TypeError('Failed to fetch'))).toBe(false);
  });
});
