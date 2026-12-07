import { describe, expect, it } from 'vitest';
import { makeScanPicture } from './scanPicture';
import { seekToFrame } from './videoSeek';
import { canCheckFrames } from './frameConfirm';

function picture(frames = 10) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 400;
  const drawn: number[] = [];
  const pic = makeScanPicture(canvas, { frames, fps: 1, draw: (f) => drawn.push(f) });
  return { pic, drawn, el: pic.element };
}

describe('the axial canvas standing in for the video element', () => {
  it('lets the capture code seek it to a slice, and draws that slice', async () => {
    const { pic, drawn, el } = picture();
    expect(canCheckFrames(el)).toBe(true);

    await seekToFrame(el, 6, 1);

    expect(drawn.at(-1)).toBe(6);
    expect(pic.shown()).toBe(6);
    expect(el.currentTime).toBeCloseTo(6.5);
    expect(el.seeking).toBe(false);
  });

  it("fires 'seeked' after a seek, as a video does", async () => {
    const { el } = picture();
    const seeked = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve()));
    el.currentTime = 3.5;
    expect(el.seeking).toBe(true);
    await seeked;
    expect(el.seeking).toBe(false);
  });

  it('keeps a seek past either end on the first or last slice', () => {
    const { pic, el } = picture(10);
    el.currentTime = 50.5;
    expect(pic.shown()).toBe(9);
    el.currentTime = -4;
    expect(pic.shown()).toBe(0);
  });

  it('reports each slice shown to the frame callbacks, at the time it starts', () => {
    const { pic, el } = picture();
    const seen: number[] = [];
    el.requestVideoFrameCallback((_now, meta) => seen.push(meta.mediaTime));
    const dropped = el.requestVideoFrameCallback(() => seen.push(-1));
    el.cancelVideoFrameCallback(dropped);
    pic.showFrame(4);
    expect(seen).toEqual([4]);
  });

  it("reports that it is ready, and the scan's size and duration", () => {
    const { el } = picture(37);
    expect(el.readyState).toBe(4);
    expect([el.videoWidth, el.videoHeight]).toEqual([512, 400]);
    expect(el.duration).toBe(37);
  });
});
