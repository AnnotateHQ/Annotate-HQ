import type { EditorAnnotation } from '@/stores/editor/types';

/** A 20-colour palette for colouring shapes by instance or by group. */
const INSTANCE_PALETTE = [
  '#e6194b',
  '#3cb44b',
  '#ffe119',
  '#4363d8',
  '#f58231',
  '#911eb4',
  '#46f0f0',
  '#f032e6',
  '#bcf60c',
  '#fabebe',
  '#008080',
  '#e6beff',
  '#9a6324',
  '#fffac8',
  '#800000',
  '#aaffc3',
  '#808000',
  '#ffd8b1',
  '#000075',
  '#808080',
];

/** A 32-bit FNV-1a hash of a string. */
function hashOf(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One colour per group number; a shape with no group is grey. */
export function groupColor(groupId: number | null | undefined): string {
  if (groupId == null) return '#888888';
  return INSTANCE_PALETTE[groupId % INSTANCE_PALETTE.length]!;
}

/**
 * One colour per object, the same on every frame, after a reload and whatever
 * other shapes are deleted: taken from its track, else from its label and
 * instance number, else from the shape itself.
 */
export function instanceColor(
  ann: Pick<EditorAnnotation, 'id' | 'labelId' | 'trackId' | 'instanceId'>,
): string {
  const key = ann.trackId
    ? `t:${ann.trackId}`
    : ann.instanceId != null
      ? `i:${ann.labelId}:${ann.instanceId}`
      : `s:${ann.id}`;
  return INSTANCE_PALETTE[hashOf(key) % INSTANCE_PALETTE.length]!;
}
