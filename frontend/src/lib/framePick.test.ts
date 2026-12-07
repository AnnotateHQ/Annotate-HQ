import { describe, expect, it } from 'vitest';
import {
  ALL_FRAMES,
  framePickRequest,
  framePickValid,
  pickedFrameCount,
  pickVideoFrames,
  samplesWithFramesIn,
  type FramePick,
} from './framePick';

const video = (datasetId: string, frames: number[]) => ({
  datasetId,
  datasetName: datasetId,
  framesByNumber: new Map(frames.map((f) => [f, `objects of ${f}`])),
});
const framesOf = (videos: ReturnType<typeof video>[]) =>
  Object.fromEntries(videos.map((v) => [v.datasetId, [...v.framesByNumber.keys()]]));
const range = (n: number, step = 1) => Array.from({ length: n }, (_, i) => i * step);

describe('pickVideoFrames', () => {
  it('takes every frame with shapes', () => {
    const videos = [video('a', [1, 2, 3])];
    expect(pickVideoFrames(videos, ALL_FRAMES)).toBe(videos);
  });

  it("takes one in N of each video's frames with shapes, from the first", () => {
    const picked = pickVideoFrames([video('a', range(25, 2)), video('b', [7, 3, 5])], {
      kind: 'step',
      n: 5,
    });
    // Counted among the frames with shapes, not by frame number.
    expect(framesOf(picked)).toEqual({ a: [0, 10, 20, 30, 40], b: [3] });
    // The objects stay with their frames.
    expect(picked[0]!.framesByNumber.get(10)).toBe('objects of 10');
  });

  it('takes N frames at random among all the videos, the same ones each time', () => {
    const videos = [video('a', range(100)), video('b', range(50))];
    const pick: FramePick = { kind: 'random', n: 30 };
    const picked = pickVideoFrames(videos, pick);
    const total = picked.reduce((n, v) => n + v.framesByNumber.size, 0);
    expect(total).toBe(30);
    expect(framesOf(pickVideoFrames(videos, pick))).toEqual(framesOf(picked));
    // Spread over both videos, not the first 30 frames.
    expect(picked.map((v) => v.datasetId)).toEqual(['a', 'b']);
    // Fewer frames than asked: all of them.
    expect(pickVideoFrames(videos, { kind: 'random', n: 500 })).toBe(videos);
  });

  it('leaves out a video left with no frame', () => {
    const picked = pickVideoFrames([video('a', range(1000)), video('b', [5])], {
      kind: 'random',
      n: 3,
    });
    expect(picked.every((v) => v.framesByNumber.size > 0)).toBe(true);
  });

  it('takes all the frames while the N cannot be used', () => {
    const videos = [video('a', [1, 2, 3])];
    for (const n of [0, -2, 1.5, Number.NaN, 200_000]) {
      expect(pickVideoFrames(videos, { kind: 'step', n })).toBe(videos);
      expect(framePickValid({ kind: 'step', n })).toBe(false);
    }
    expect(framePickValid({ kind: 'random', n: 20_001 })).toBe(false);
    expect(framePickValid({ kind: 'random', n: 1 })).toBe(true);
  });
});

describe('pickedFrameCount', () => {
  it('counts the frames pickVideoFrames takes, without listing them', () => {
    const videos = [video('a', range(25, 2)), video('b', [7, 3, 5]), video('c', range(1000))];
    const total = (list: ReturnType<typeof video>[]) =>
      list.reduce((n, v) => n + v.framesByNumber.size, 0);
    const picks: FramePick[] = [
      ALL_FRAMES,
      { kind: 'step', n: 1 },
      { kind: 'step', n: 5 },
      { kind: 'step', n: 3000 },
      { kind: 'step', n: 0 },
      { kind: 'random', n: 30 },
      { kind: 'random', n: 5000 },
    ];
    for (const pick of picks) {
      expect(pickedFrameCount(videos, pick)).toBe(total(pickVideoFrames(videos, pick)));
    }
  });
});

describe('samplesWithFramesIn', () => {
  it('keeps the samples with a frame among those taken', () => {
    const samples = [video('a', [1, 2]), video('a', [3]), video('b', [4]), video('c', [5])];
    const taken = [video('a', [2]), video('b', [6])];
    expect(samplesWithFramesIn(samples, taken)).toEqual([samples[0]]);
  });
});

describe('framePickRequest', () => {
  it('says the choice as the export asks for it', () => {
    expect(framePickRequest(ALL_FRAMES)).toEqual({ frame_step: 1, random_frames: null });
    expect(framePickRequest({ kind: 'step', n: 30 })).toEqual({
      frame_step: 30,
      random_frames: null,
    });
    expect(framePickRequest({ kind: 'random', n: 400 })).toEqual({
      frame_step: 1,
      random_frames: 400,
    });
  });
});
