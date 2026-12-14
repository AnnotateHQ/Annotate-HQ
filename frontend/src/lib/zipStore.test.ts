import { describe, it, expect } from 'vitest';
import { crc32, storeZip } from './zipStore';

/** The entries a zip lists in its central directory, read from its zip64 end record. */
function listed(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const locator = end - 20;
  expect(view.getUint32(locator, true)).toBe(0x07064b50);
  const end64 = Number(view.getBigUint64(locator + 8, true));
  expect(view.getUint32(end64, true)).toBe(0x06064b50);
  const count = Number(view.getBigUint64(end64 + 32, true));
  let at = Number(view.getBigUint64(end64 + 48, true));
  const out: { name: string; crc: number; size: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const crc = view.getUint32(at + 16, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const name = new TextDecoder().decode(bytes.slice(at + 46, at + 46 + nameLength));
    const extra = at + 46 + nameLength;
    out.push({
      name,
      crc,
      size: Number(view.getBigUint64(extra + 4, true)),
      offset: Number(view.getBigUint64(extra + 20, true)),
    });
    at = extra + extraLength;
  }
  return out;
}

describe('storeZip', () => {
  it('computes the CRC-32 a zip keeps', async () => {
    expect((await crc32(new Blob(['hello']))).toString(16)).toBe('3610a686');
    expect(await crc32(new Blob([]))).toBe(0);
  });

  it('lists each file with its checksum and size, and keeps its bytes as they are', async () => {
    const big = new Uint8Array(70_000).map((_, i) => i % 251);
    const zip = await storeZip([
      { path: 'IM0001.dcm', file: new Blob(['hello']) },
      { path: 'séries/IM0002', file: new Blob([big]) },
    ]);
    const bytes = new Uint8Array(await zip.arrayBuffer());
    const entries = listed(bytes);
    expect(entries.map((e) => [e.name, e.size])).toEqual([
      ['IM0001.dcm', 5],
      ['séries/IM0002', 70_000],
    ]);
    expect(entries[0]!.crc).toBe(0x3610a686);
    expect(entries[1]!.crc).toBe(await crc32(new Blob([big])));
    // Each file's bytes follow its local header unchanged.
    const view = new DataView(bytes.buffer);
    const second = entries[1]!.offset;
    expect(view.getUint32(second, true)).toBe(0x04034b50);
    const start =
      second + 30 + view.getUint16(second + 26, true) + view.getUint16(second + 28, true);
    expect(bytes.slice(start, start + big.length)).toEqual(big);
  });

  it('tells how much it has read', async () => {
    const seen: [number, number][] = [];
    await storeZip(
      [
        { path: 'a', file: new Blob(['12']) },
        { path: 'b', file: new Blob(['345']) },
      ],
      (done, total) => seen.push([done, total]),
    );
    expect(seen).toEqual([
      [2, 5],
      [5, 5],
    ]);
  });
});
