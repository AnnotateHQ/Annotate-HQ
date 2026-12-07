import { afterEach, describe, expect, it } from 'vitest';
import api from './client';
import { listMarkedSamples } from './trainingExports';

const realAdapter = api.defaults.adapter;

describe('listMarkedSamples', () => {
  afterEach(() => {
    api.defaults.adapter = realAdapter;
  });

  it('sends each label as its own label_ids, as the server reads a list', async () => {
    let url = '';
    api.defaults.adapter = async (config) => {
      url = api.getUri(config);
      return { data: [], status: 200, statusText: 'OK', headers: {}, config };
    };
    await listMarkedSamples('w1', ['a', 'b'], 'final');
    expect(url).toContain(
      '/training-exports/marks?workspace_id=w1&source=final&label_ids=a&label_ids=b',
    );
  });
});
