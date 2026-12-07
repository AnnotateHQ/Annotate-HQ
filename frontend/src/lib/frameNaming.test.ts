import { afterEach, describe, expect, it } from 'vitest';
import { frameName, frameNaming, namingFor, stretchName, taggedText } from './frameNaming';
import { sampleTypeName } from './sampleTypes';
import { useScanStore } from '../stores/editor/scanStore';
import { useWorkspaceKindStore } from '../stores/workspaceKindStore';

afterEach(() => {
  useScanStore.getState().setIsScan(false);
  useWorkspaceKindStore.getState().setKind(null);
});

/** A CT scan has slices, not frames, and no fps. */
describe('frame naming', () => {
  it('names a video by frames from 0 and a scan by slices from 1', () => {
    const v = namingFor('video');
    const s = namingFor('ct');
    expect([v.word, v.show(0), v.read(0), v.thing]).toEqual(['frame', 0, 0, 'video']);
    expect([s.word, s.show(0), s.read(1), s.thing]).toEqual(['slice', 1, 0, 'scan']);
    expect(s.count(1)).toBe('1 slice');
    expect(s.count(120)).toBe('120 slices');
    expect(s.span(0, 9)).toBe('slices 1 to 10');
  });

  it('follows the dataset open in the editor', () => {
    expect(taggedText(5, 10, 14)).toBe('Tagged 5 frames (10\u201314)');
    useScanStore.getState().setIsScan(true);
    expect(taggedText(5, 10, 14)).toBe('Tagged 5 slices (11\u201315)');
    expect(frameName(0)).toBe('slice 1');
    expect(stretchName(3, 3)).toBe('slice 4');
    expect(stretchName(3, 9)).toBe('slices 4 to 10');
  });

  it("follows the open workspace's kind outside the editor", () => {
    expect(frameNaming().words).toBe('frames');
    useWorkspaceKindStore.getState().setKind('ct');
    expect(frameNaming().words).toBe('slices');
    useWorkspaceKindStore.getState().setKind('video');
    expect(frameNaming().words).toBe('frames');
  });
});

describe('sample type names', () => {
  it('names the sample types of a scan in slices', () => {
    const s = namingFor('ct');
    expect(sampleTypeName('full_video', s)).toBe('Whole scan');
    expect(sampleTypeName('frame_range', s)).toBe('Slice range');
    expect(sampleTypeName('keyframes', s)).toBe('Sampled slices');
    expect(sampleTypeName('clips', s)).toBe('Slice ranges');
  });

  it('names the sample types of a video in frames', () => {
    const v = namingFor('video');
    expect(sampleTypeName('full_video', v)).toBe('Full video');
    expect(sampleTypeName('frame_range', v)).toBe('Frame range');
    expect(sampleTypeName('reduced_fps', v)).toBe('Reduced fps');
    expect(sampleTypeName('clips', v)).toBe('Clips');
  });
});
