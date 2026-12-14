// The test media of the workflow suite, made on the spot: videos by ffmpeg, a DICOM series
// written here (CT slices of a made-up body), and zip files of slices. Kept between runs in
// test-results/workflows-media.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

export const MEDIA = fileURLToPath(new URL('../../test-results/workflows-media/', import.meta.url));
mkdirSync(MEDIA, { recursive: true });

/** The CT fixture of the e2e suite: 64 x 64 voxels, 40 slices. */
export const TINY_CT = fileURLToPath(new URL('../fixtures/tiny-ct.nii.gz', import.meta.url));

export interface VideoSpec {
  width: number;
  height: number;
  fps: number;
  seconds: number;
  sound?: boolean;
  /** A phone video: stored landscape with a rotation tag, shown portrait. */
  rotate?: 90;
}

/**
 * A video of ffmpeg's test picture (moving colours, a clock in the corner), with a beep each
 * second when it has sound. Made once per name.
 */
export function video(name: string, spec: VideoSpec): string {
  const out = join(MEDIA, `${name}.mp4`);
  if (existsSync(out)) return out;
  const args = [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${spec.width}x${spec.height}:rate=${spec.fps}:duration=${spec.seconds}`,
  ];
  if (spec.sound)
    args.push(
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=660:sample_rate=48000:duration=${spec.seconds},volume='if(lt(mod(t,1),0.1),1,0.1)':eval=frame`,
    );
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
  if (spec.sound) args.push('-c:a', 'aac', '-b:a', '96k', '-shortest');
  if (spec.rotate) {
    // A rotation tag is set while copying, as an input option of the copy.
    const plain = join(MEDIA, `${name}.plain.mp4`);
    execFileSync('ffmpeg', [...args, plain]);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-display_rotation:v:0',
      String(spec.rotate),
      '-i',
      plain,
      '-c',
      'copy',
      out,
    ]);
  } else {
    execFileSync('ffmpeg', [...args, out]);
  }
  return out;
}

/** How many black or white blocks carry the number of a picture of codedVideo (up to 8191). */
export const CODE_BITS = 13;
/** The height of the band of blocks, as a share of the picture's height. */
export const CODE_BAND = 96 / 720;

/**
 * A video whose pictures carry their own number: a band of CODE_BITS black (0) or white (1)
 * blocks across the top, the highest bit on the left, over ffmpeg's test picture. `first` is the
 * number of the first picture, to tell videos apart. Made once per name.
 */
export function codedVideo(
  name: string,
  spec: { width: number; height: number; fps: number; seconds: number; first?: number },
): string {
  const out = join(MEDIA, `${name}.mp4`);
  if (existsSync(out)) return out;
  const band = Math.round((spec.height * CODE_BAND) / 2) * 2;
  const bit = `mod(floor((N+${spec.first ?? 0})/pow(2,${CODE_BITS - 1}-X)),2)`;
  const graph =
    `nullsrc=s=${CODE_BITS}x2:r=${spec.fps}:d=${spec.seconds},format=gray,` +
    `geq=lum='if(${bit},255,0)',scale=${spec.width}:${band}:flags=neighbor,format=yuv420p[code];` +
    `testsrc2=s=${spec.width}x${spec.height - band}:r=${spec.fps}:d=${spec.seconds},` +
    `format=yuv420p[pic];[code][pic]vstack`;
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-filter_complex',
    graph,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    out,
  ]);
  return out;
}

/** A phone-like video made by phoneVideo. */
export interface PhoneVideo {
  path: string;
  /** How many pictures it has. */
  pictures: number;
  /** Which pictures (counted from 0) are white flashes, each with a beep at its own time. */
  flashes: number[];
}

/**
 * A phone-like video: HEVC in a .MOV with a portrait rotation tag, about 30 pictures a second
 * whose times are a few ms off the regular ones, two places where pictures were dropped (3 in
 * all) and a last picture that comes late, with its sound. Five white flash pictures each have a
 * beep at their own time, so the sound can be checked against the pictures. Made once per name.
 */
export function phoneVideo(name: string): PhoneVideo {
  const dropped = new Set([200, 201, 400]);
  const flashed = [60, 150, 330, 450, 570];
  const kept: number[] = [];
  const times: number[] = [];
  for (let i = 0; i < 600; i++) {
    if (dropped.has(i)) continue;
    kept.push(i);
    times.push(i / 30 + 0.006 * Math.sin(i * 1.7));
  }
  times[times.length - 1]! += 0.12;
  const flashes = flashed.map((i) => kept.indexOf(i));
  const out = join(MEDIA, `${name}.mov`);
  const result = { path: out, pictures: kept.length, flashes };
  if (existsSync(out)) return result;
  const dir = join(MEDIA, name);
  mkdirSync(dir, { recursive: true });
  const enable = flashed.map((i) => `eq(n,${i})`).join('+');
  const drop = [...dropped].map((i) => `eq(n,${i})`).join('+');
  // After the drop, picture N was picture O of the regular video.
  const O = `(N+2*gte(N,200)+gte(N,398))`;
  const pts = `(${O}/30+0.006*sin(${O}*1.7)+0.12*eq(N,${kept.length - 1}))/TB`;
  const pictures = join(dir, 'pictures.mkv');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=640x360:r=30:d=20',
    '-vf',
    `drawbox=x=0:y=0:w=iw:h=ih:c=white:t=fill:enable='${enable}',select='not(${drop})',settb=1/19200,setpts='${pts}'`,
    '-fps_mode',
    'passthrough',
    // Without it ffmpeg puts each picture back on the regular 1/30 s steps.
    '-enc_time_base:v',
    'filter',
    '-c:v',
    'ffv1',
    pictures,
  ]);
  // The sound: silence, and a 1 kHz beep of 60 ms at the time of each flash.
  const rate = 48_000;
  const samples = Math.ceil((times.at(-1)! + 1 / 30) * rate);
  const pcm = Buffer.alloc(samples * 2);
  for (const k of flashes) {
    const at = Math.round(times[k]! * rate);
    for (let j = 0; j < rate * 0.06; j++)
      pcm.writeInt16LE(Math.round(16000 * Math.sin((2 * Math.PI * 1000 * j) / rate)), (at + j) * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(pcm.length, 40);
  writeFileSync(join(dir, 'sound.wav'), Buffer.concat([head, pcm]));
  const plain = join(dir, 'plain.mov');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-i',
    pictures,
    '-i',
    join(dir, 'sound.wav'),
    '-fps_mode',
    'passthrough',
    '-enc_time_base:v',
    'demux',
    '-c:v',
    'libx265',
    '-x265-params',
    'log-level=error',
    '-tag:v',
    'hvc1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-video_track_timescale',
    '600',
    plain,
  ]);
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-display_rotation:v:0',
    '90',
    '-i',
    plain,
    '-c',
    'copy',
    out,
  ]);
  return result;
}

/**
 * The times (s) at which beeps start in a sound file: the first 2 ms window over a loud level
 * after 0.2 s of quiet, to the sample where it first rises.
 */
export function beepTimes(path: string): number[] {
  const rate = 8000;
  const raw = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'],
    { maxBuffer: 1 << 28 },
  );
  const at = (i: number) => Math.abs(raw.readInt16LE(i * 2));
  const w = 16;
  const windows = Math.floor(raw.length / 2 / w);
  const peak: number[] = [];
  for (let k = 0; k < windows; k++) {
    let m = 0;
    for (let i = k * w; i < (k + 1) * w; i++) m = Math.max(m, at(i));
    peak.push(m);
  }
  const quiet = Math.round((0.2 * rate) / w);
  const found: number[] = [];
  for (let k = quiet; k < windows; k++) {
    if (peak[k]! < 4000) continue;
    // Quiet before, apart from the 4 ms in which a beep rises.
    if (peak.slice(k - quiet, k - 2).some((m) => m >= 1000)) continue;
    let i = (k - 2) * w;
    while (at(i) < 1000) i++;
    found.push(i / rate);
    k += quiet;
  }
  return found;
}

/** Where the red square of twoObjects is at a frame, in the 640 x 360 picture. */
export function squareAt(frame: number, seconds = 10, fps = 25) {
  const t = frame / fps;
  const x = 40 + t * (480 / seconds);
  const y = 140 + 60 * Math.sin(t);
  return { x, y, width: 80, height: 80 };
}

/**
 * Two objects for AI work: a red square moving on a known path (squareAt) across a dark
 * picture, and a green box that stays below its path, at GREEN_BOX.
 */
export function twoObjects(name: string, seconds = 12, fps = 25): string {
  const out = join(MEDIA, `${name}.mp4`);
  if (existsSync(out)) return out;
  const g = GREEN_BOX;
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=0x202830:size=640x360:rate=${fps}:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `color=c=red:size=80x80:rate=${fps}:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `color=c=0x22c55e:size=${g.width}x${g.height}:rate=${fps}:duration=${seconds}`,
    '-filter_complex',
    `[0][1]overlay=x='40+t*${(480 / seconds).toFixed(3)}':y='140+60*sin(t)'[a];[a][2]overlay=x=${g.x}:y=${g.y}`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    out,
  ]);
  return out;
}
export const GREEN_BOX = { x: 460, y: 292, width: 120, height: 56 };

/** How much two boxes overlap: 0 to 1. */
export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.width * a.height + b.width * b.height - inter);
}
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** The box around a polygon's points. */
export function boxOf(points: number[][]): Box {
  const xs = points.map((p) => p[0]!);
  const ys = points.map((p) => p[1]!);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// ── DICOM ──

/**
 * A made-up body: an oval of soft tissue (40 HU), a bright ball inside (150 HU) on the patient's
 * left, air around (-1000 HU). The value at column c, row r of file k (k = 0 is the lowest).
 */
export function phantomHU(
  c: number,
  r: number,
  k: number,
  { rows = 96, cols = 96, slices = 24 } = {},
): number {
  const ballR = Math.max(0, 1 - ((k - slices / 2) / (slices / 3)) ** 2);
  const body = ((c - cols / 2) / (cols * 0.42)) ** 2 + ((r - rows / 2) / (rows * 0.32)) ** 2 <= 1;
  const ball = (c - cols * 0.6) ** 2 + (r - rows / 2) ** 2 <= (rows * 0.15 * ballR) ** 2;
  return ball ? 150 : body ? 40 : -1000;
}
function slicePixels(rows: number, cols: number, k: number, slices: number): Int16Array {
  const px = new Int16Array(rows * cols);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) px[r * cols + c] = phantomHU(c, r, k, { rows, cols, slices });
  return px;
}

function element(group: number, el: number, vr: string, value: Buffer): Buffer {
  const long = ['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr);
  const head = Buffer.alloc(long ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(el, 2);
  head.write(vr, 4, 'latin1');
  if (long) head.writeUInt32LE(value.length, 8);
  else head.writeUInt16LE(value.length, 6);
  return Buffer.concat([head, value]);
}
const str = (s: string, pad = ' ') => {
  const b = Buffer.from(s, 'latin1');
  return b.length % 2 ? Buffer.concat([b, Buffer.from(pad, 'latin1')]) : b;
};
const us = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
};

/**
 * A CT series of `slices` DICOM files (Explicit VR Little Endian), 5 mm apart, written to
 * `dir`. Returns the paths in order.
 */
export function dicomSeries(
  dir: string,
  { slices = 24, rows = 96, cols = 96, seed = 1 } = {},
): string[] {
  const folder = join(MEDIA, dir);
  mkdirSync(folder, { recursive: true });
  const root = `1.2.826.0.1.3680043.8.498.${seed}${Date.now() % 1_000_000}`;
  const study = `${root}.1`;
  const series = `${root}.2`;
  const paths: string[] = [];
  for (let k = 0; k < slices; k++) {
    const path = join(folder, `slice${String(k + 1).padStart(3, '0')}.dcm`);
    paths.push(path);
    if (existsSync(path)) continue;
    const sop = `${root}.3.${k + 1}`;
    const ct = '1.2.840.10008.5.1.4.1.1.2';
    const ts = '1.2.840.10008.1.2.1';
    const metaBody = Buffer.concat([
      element(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
      element(0x0002, 0x0002, 'UI', str(ct, '\0')),
      element(0x0002, 0x0003, 'UI', str(sop, '\0')),
      element(0x0002, 0x0010, 'UI', str(ts, '\0')),
    ]);
    const groupLen = Buffer.alloc(4);
    groupLen.writeUInt32LE(metaBody.length, 0);
    const meta = Buffer.concat([element(0x0002, 0x0000, 'UL', groupLen), metaBody]);
    const pixels = Buffer.from(slicePixels(rows, cols, k, slices).buffer);
    const data = Buffer.concat([
      element(0x0008, 0x0016, 'UI', str(ct, '\0')),
      element(0x0008, 0x0018, 'UI', str(sop, '\0')),
      element(0x0008, 0x0060, 'CS', str('CT')),
      element(0x0008, 0x103e, 'LO', str('Workflow test series')),
      element(0x0010, 0x0010, 'PN', str('Test^Phantom')),
      element(0x0018, 0x0050, 'DS', str('5')),
      element(0x0020, 0x000d, 'UI', str(study, '\0')),
      element(0x0020, 0x000e, 'UI', str(series, '\0')),
      element(0x0020, 0x0013, 'IS', str(String(k + 1))),
      element(0x0020, 0x0032, 'DS', str(`-120\\-120\\${(k * 5).toFixed(1)}`)),
      element(0x0020, 0x0037, 'DS', str('1\\0\\0\\0\\1\\0')),
      element(0x0028, 0x0002, 'US', us(1)),
      element(0x0028, 0x0004, 'CS', str('MONOCHROME2')),
      element(0x0028, 0x0010, 'US', us(rows)),
      element(0x0028, 0x0011, 'US', us(cols)),
      element(0x0028, 0x0030, 'DS', str('2.5\\2.5')),
      element(0x0028, 0x0100, 'US', us(16)),
      element(0x0028, 0x0101, 'US', us(16)),
      element(0x0028, 0x0102, 'US', us(15)),
      element(0x0028, 0x0103, 'US', us(1)),
      element(0x0028, 0x1050, 'DS', str('40')),
      element(0x0028, 0x1051, 'DS', str('400')),
      element(0x0028, 0x1052, 'DS', str('0')),
      element(0x0028, 0x1053, 'DS', str('1')),
      element(0x7fe0, 0x0010, 'OW', pixels),
    ]);
    writeFileSync(
      path,
      Buffer.concat([Buffer.alloc(128), Buffer.from('DICM', 'latin1'), meta, data]),
    );
  }
  return paths;
}

// ── zip ──

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of files (deflated), each under its name in `names`. */
export function zip(name: string, files: { path: string; name: string }[]): string {
  const out = join(MEDIA, name);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = readFileSync(f.path);
    const packed = deflateRawSync(raw);
    const fname = Buffer.from(f.name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(fname.length, 26);
    locals.push(local, fname, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(fname.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, fname);
    offset += 30 + fname.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(out, Buffer.concat([...locals, ...centrals, end]));
  return out;
}

/** How long a video is and how many frames it has, by ffprobe. */
export function probe(path: string): {
  frames: number;
  fps: number;
  width: number;
  height: number;
} {
  const j = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-count_packets',
      '-show_entries',
      'stream=width,height,r_frame_rate,nb_read_packets',
      '-of',
      'json',
      path,
    ]).toString(),
  ) as {
    streams: { width: number; height: number; r_frame_rate: string; nb_read_packets: string }[];
  };
  const s = j.streams[0]!;
  const [n, d] = s.r_frame_rate.split('/').map(Number);
  return { frames: Number(s.nb_read_packets), fps: n! / d!, width: s.width, height: s.height };
}
