import type { FrameNaming } from './frameNaming';

/**
 * A sample's type as shown to people, worded for a video or for a CT scan
 * (where frames are slices, the full video is the whole scan, and frame ranges
 * are slice ranges).
 */
export function sampleTypeName(type: string | null | undefined, n: FrameNaming): string {
  const scan = n.thing === 'scan';
  switch (type) {
    case 'full_video':
      return scan ? 'Whole scan' : 'Full video';
    case 'frame_range':
      return scan ? 'Slice range' : 'Frame range';
    case 'reduced_fps':
      return scan ? 'Sampled slices' : 'Reduced fps';
    case 'keyframes':
      return scan ? 'Sampled slices' : 'Sampled frames';
    case 'clips':
      return scan ? 'Slice ranges' : 'Clips';
    default:
      return type ? type.replace(/_/g, ' ') : 'N/A';
  }
}
