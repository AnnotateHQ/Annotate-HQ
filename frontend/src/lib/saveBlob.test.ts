import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveBlob } from './saveBlob';

describe('saveBlob', () => {
  const created = vi.fn(() => 'blob:x');
  const revoked = vi.fn();
  const clicked: { download: string; href: string }[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    URL.createObjectURL = created;
    URL.revokeObjectURL = revoked;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ download: this.download, href: this.href });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    created.mockClear();
    revoked.mockClear();
    clicked.length = 0;
  });

  it('saves the blob under its name, and lets go of it only once the download has started', () => {
    saveBlob(new Blob(['zip']), 'export.zip');
    expect(clicked).toEqual([{ download: 'export.zip', href: 'blob:x' }]);
    expect(revoked).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revoked).toHaveBeenCalledWith('blob:x');
  });
});
