import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { resolve } from 'node:path';
import AnnotateHQLogo from './AnnotateHQLogo';

/** The top-left pixel of an 8-bit RGBA PNG. On the first row every filter
 *  leaves the first pixel's bytes as stored, so no unfiltering is needed. */
function topLeftPixel(png: Buffer): number[] {
  let at = 8;
  let colorType = -1;
  const idat: Buffer[] = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') colorType = data[9]!;
    if (type === 'IDAT') idat.push(data);
    at += 12 + length;
  }
  expect(colorType).toBe(6); // RGBA
  const rows = inflateSync(Buffer.concat(idat));
  return Array.from(rows.subarray(1, 5));
}

// The logo sits on the beige sign-in page and sidebar, where a white background would show
// as a white square.
describe('the logo', () => {
  it('has a transparent background', () => {
    const png = readFileSync(resolve(__dirname, '../../public/annotatehq-logo.png'));
    expect(topLeftPixel(png)[3]).toBe(0);
  });

  it('is not drawn on a white tile', () => {
    render(<AnnotateHQLogo size={26} />);
    expect(screen.getByAltText('Annotate HQ')).not.toHaveClass('bg-white');
  });
});
