import { afterEach, describe, expect, it } from 'vitest';
import api from './client';
import { downloadSampleMask } from './exports';
import { extractErrorMessage } from '@/lib/apiErrors';

const realAdapter = api.defaults.adapter;

describe('downloadSampleMask', () => {
  afterEach(() => {
    api.defaults.adapter = realAdapter;
  });

  it("says the server's reason when the mask cannot be made", async () => {
    api.defaults.adapter = async (config) => {
      const err = Object.assign(new Error('Request failed with status code 404'), {
        isAxiosError: true,
        config,
        response: {
          status: 404,
          data: new Blob([JSON.stringify({ detail: 'This sample has no scan.' })]),
        },
      });
      throw err;
    };
    const error = await downloadSampleMask('s1').catch((e: unknown) => e);
    expect(extractErrorMessage(error)).toBe('This sample has no scan.');
  });

  it('waits as long as the server does for a large scan', async () => {
    let timeout: number | undefined;
    api.defaults.adapter = async (config) => {
      timeout = config.timeout;
      return { data: new Blob(['zip']), status: 200, statusText: 'OK', headers: {}, config };
    };
    await downloadSampleMask('s1');
    expect(timeout).toBe(300_000);
  });
});
