/**
 * Puts files in one zip, uncompressed, without holding them in memory: the
 * zip is a Blob made of the headers and the files themselves, so a series of
 * DICOM slices picked as a folder uploads as one scan. Each file is read once,
 * for its checksum.
 *
 * Every entry is written in the zip64 form, so a zip may pass 4 GB. The
 * server's zip reader (Python's zipfile) reads that form at any size.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Reads a file in parts of this size for its checksum. */
const READ_PART = 8 * 1024 * 1024;

/** A Blob's CRC-32, the checksum a zip keeps for each file. */
export async function crc32(blob: Blob): Promise<number> {
  let crc = 0xffffffff;
  for (let at = 0; at < blob.size; at += READ_PART) {
    const bytes = new Uint8Array(await blob.slice(at, at + READ_PART).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const MAX32 = 0xffffffff;
/** Version 4.5: zip64. */
const VERSION = 45;
/** The names are UTF-8. */
const UTF8 = 0x0800;

class Bytes {
  private view: DataView;
  readonly data: Uint8Array;
  private at = 0;
  constructor(size: number) {
    this.data = new Uint8Array(size);
    this.view = new DataView(this.data.buffer);
  }
  u16(v: number) {
    this.view.setUint16(this.at, v, true);
    this.at += 2;
    return this;
  }
  u32(v: number) {
    this.view.setUint32(this.at, v >>> 0, true);
    this.at += 4;
    return this;
  }
  u64(v: number) {
    this.view.setBigUint64(this.at, BigInt(v), true);
    this.at += 8;
    return this;
  }
  raw(b: Uint8Array) {
    this.data.set(b, this.at);
    this.at += b.length;
    return this;
  }
}

/** One file to put in a zip, under a path inside it. */
export interface ZipEntry {
  path: string;
  file: Blob;
}

/** A zip of the files, uncompressed. `onRead` is told how many bytes have been
 *  read so far, out of `total`. */
export async function storeZip(
  entries: ZipEntry[],
  onRead?: (done: number, total: number) => void,
): Promise<Blob> {
  const encoder = new TextEncoder();
  const total = entries.reduce((n, e) => n + e.file.size, 0);
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  let read = 0;
  for (const { path, file } of entries) {
    const name = encoder.encode(path);
    const crc = await crc32(file);
    read += file.size;
    onRead?.(read, total);
    // Local header: the sizes are in its zip64 field.
    const local = new Bytes(30 + name.length + 20)
      .u32(0x04034b50)
      .u16(VERSION)
      .u16(UTF8)
      .u16(0) // stored
      .u16(0) // time
      .u16(0x21) // date: 1 January 1980
      .u32(crc)
      .u32(MAX32)
      .u32(MAX32)
      .u16(name.length)
      .u16(20)
      .raw(name)
      .u16(0x0001)
      .u16(16)
      .u64(file.size)
      .u64(file.size);
    parts.push(local.data, file);
    central.push(
      new Bytes(46 + name.length + 28)
        .u32(0x02014b50)
        .u16(VERSION)
        .u16(VERSION)
        .u16(UTF8)
        .u16(0)
        .u16(0)
        .u16(0x21)
        .u32(crc)
        .u32(MAX32)
        .u32(MAX32)
        .u16(name.length)
        .u16(28)
        .u16(0) // comment
        .u16(0) // disk
        .u16(0) // internal attributes
        .u32(0) // external attributes
        .u32(MAX32)
        .raw(name)
        .u16(0x0001)
        .u16(24)
        .u64(file.size)
        .u64(file.size)
        .u64(offset).data,
    );
    offset += local.data.length + file.size;
  }
  const directorySize = central.reduce((n, c) => n + c.length, 0);
  const directoryAt = offset;
  const end64At = directoryAt + directorySize;
  const end = new Bytes(56 + 20 + 22)
    // zip64 end of central directory record
    .u32(0x06064b50)
    .u64(44)
    .u16(VERSION)
    .u16(VERSION)
    .u32(0)
    .u32(0)
    .u64(entries.length)
    .u64(entries.length)
    .u64(directorySize)
    .u64(directoryAt)
    // zip64 end of central directory locator
    .u32(0x07064b50)
    .u32(0)
    .u64(end64At)
    .u32(1)
    // end of central directory record: the zip64 one holds the numbers
    .u32(0x06054b50)
    .u16(0)
    .u16(0)
    .u16(0xffff)
    .u16(0xffff)
    .u32(MAX32)
    .u32(MAX32)
    .u16(0);
  return new Blob([...parts, ...(central as BlobPart[]), end.data], {
    type: 'application/zip',
  });
}
