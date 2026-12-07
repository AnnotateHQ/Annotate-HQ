import { describe, it, expect } from 'vitest';
import { datasetsPollMs } from './datasetPolling';

const ds = (
  id: string,
  video_status: 'pending' | 'uploading' | 'processing' | 'ready' | 'error',
) => ({
  id,
  video_status,
});
const nothingHere = () => false;

describe('datasetsPollMs', () => {
  it('asks often while a file is uploading or processing, here or elsewhere', () => {
    expect(datasetsPollMs([ds('a', 'ready'), ds('b', 'processing')], nothingHere)).toBe(5_000);
    expect(datasetsPollMs([ds('a', 'uploading')], nothingHere)).toBe(5_000);
    expect(datasetsPollMs([ds('a', 'pending')], (id) => id === 'a')).toBe(5_000);
  });

  // A card whose upload started in another tab stayed "pending" until a reload.
  it('still asks while a dataset waits for its file', () => {
    expect(datasetsPollMs([ds('a', 'ready'), ds('b', 'pending')], nothingHere)).toBe(15_000);
  });

  it('stops once every dataset is ready or failed', () => {
    expect(datasetsPollMs([ds('a', 'ready'), ds('b', 'error')], nothingHere)).toBe(false);
    expect(datasetsPollMs([], nothingHere)).toBe(false);
  });
});
