import { describe, expect, it } from 'vitest';
import {
  asNumber,
  asObject,
  asString,
  readJson,
  readReply,
  replyAs,
  UNREADABLE_REPLY,
} from './json';

const reply = (body: string) => new Response(body, { status: 200 });

describe('asObject', () => {
  it('keeps an object', () => {
    expect(asObject({ a: 1 })).toEqual({ a: 1 });
  });

  it('refuses everything else', () => {
    for (const v of [null, undefined, [1], 'text', 3, true]) expect(asObject(v)).toBeUndefined();
  });
});

describe('asString and asNumber', () => {
  it('keep a value of their type and drop the rest', () => {
    expect(asString('a')).toBe('a');
    expect(asString('')).toBe('');
    expect(asString(1)).toBeUndefined();
    expect(asNumber(0)).toBe(0);
    expect(asNumber('1')).toBeUndefined();
    expect(asNumber(null)).toBeUndefined();
  });
});

describe('replyAs', () => {
  it('returns an object whose named fields have the expected types', () => {
    const body: unknown = { job_id: 'j1', num_frames: 3, extra: [1] };
    expect(replyAs<{ job_id: string; num_frames: number }>(body, { job_id: 'string' })).toBe(body);
  });

  it('checks each JSON type', () => {
    type All = { s: string; n: number; b: boolean; a: number[]; o: { x: number } };
    const body = { s: '', n: 0, b: false, a: [], o: {} };
    const fields = { s: 'string', n: 'number', b: 'boolean', a: 'array', o: 'object' } as const;
    expect(replyAs<All>(body, fields)).toBe(body);
    expect(() => replyAs<All>({ ...body, o: [] }, fields)).toThrow(UNREADABLE_REPLY);
    expect(() => replyAs<All>({ ...body, a: {} }, fields)).toThrow(UNREADABLE_REPLY);
    expect(() => replyAs<All>({ ...body, o: null }, fields)).toThrow(UNREADABLE_REPLY);
  });

  it('refuses a missing field or one of another type', () => {
    type Started = { job_id: string };
    expect(() => replyAs<Started>({}, { job_id: 'string' })).toThrow(UNREADABLE_REPLY);
    expect(() => replyAs<Started>({ job_id: 7 }, { job_id: 'string' })).toThrow(UNREADABLE_REPLY);
  });

  it('refuses a body that is not an object', () => {
    for (const v of [null, [], 'text', 3]) {
      expect(() => replyAs<object>(v)).toThrow(UNREADABLE_REPLY);
    }
  });
});

describe('readJson and readReply', () => {
  it('read a response body', async () => {
    expect(await readJson(reply('[1,2]'))).toEqual([1, 2]);
    expect(await readReply<{ a: number }>(reply('{"a":1}'), { a: 'number' })).toEqual({ a: 1 });
  });

  it('reject a body that does not have the expected shape', async () => {
    await expect(readReply<{ a: number }>(reply('{"a":"1"}'), { a: 'number' })).rejects.toThrow(
      UNREADABLE_REPLY,
    );
    await expect(readReply(reply('null'))).rejects.toThrow(UNREADABLE_REPLY);
  });

  it('reject a body that is not JSON', async () => {
    await expect(readJson(reply('<html>'))).rejects.toThrow();
  });
});
