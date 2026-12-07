import { describe, expect, it } from 'vitest';
import type { EditorAnnotation } from '@/stores/editor/types';
import {
  annotationById,
  annotationsCovering,
  annotationsOnFrame,
  spanningAnnotations,
} from './annotationIndex';

const ann = (id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation => ({
  id,
  labelId: 'l1',
  labelName: 'Tool',
  labelColor: '#f00',
  frameNumber: 0,
  type: 'bounding_box',
  geometry: [],
  source: 'manual',
  visible: true,
  ...over,
});

// A mixed layer: shapes on frames, tags with and without a span, texts.
function layer(n: number): EditorAnnotation[] {
  const list: EditorAnnotation[] = [];
  for (let i = 0; i < n; i++) {
    const frameNumber = (i * 7) % 40;
    if (i % 11 === 0) {
      list.push(
        ann(`t${i}`, {
          type: 'tag',
          frameNumber,
          frameStart: frameNumber,
          frameEnd: frameNumber + 5,
        }),
      );
    } else if (i % 13 === 0) {
      list.push(
        ann(`x${i}`, {
          type: 'text',
          frameNumber,
          frameStart: frameNumber,
          frameEnd: frameNumber + 3,
        }),
      );
    } else if (i % 5 === 0) {
      list.push(ann(`g${i}`, { type: 'tag', frameNumber }));
    } else {
      list.push(ann(`b${i}`, { frameNumber }));
    }
  }
  return list;
}

const covers = (frame: number) => (a: EditorAnnotation) =>
  a.frameNumber === frame ||
  (a.frameStart != null && a.frameEnd != null && a.frameStart <= frame && frame <= a.frameEnd);

describe('annotationIndex', () => {
  const list = layer(500);

  it('finds by id as Array.find does', () => {
    for (const id of ['b1', 't0', 'x13', 'g5', 'nope', null, undefined]) {
      expect(annotationById(list, id)).toBe(id == null ? undefined : list.find((a) => a.id === id));
    }
  });

  it("lists a frame's own annotations in order, as a filter does", () => {
    for (let frame = -1; frame < 45; frame++) {
      expect([...annotationsOnFrame(list, frame)]).toEqual(
        list.filter((a) => a.frameNumber === frame),
      );
    }
  });

  it('lists what covers a frame, spans included, each once and in order', () => {
    for (let frame = 0; frame < 45; frame++) {
      expect(annotationsCovering(list, frame, covers(frame))).toEqual(list.filter(covers(frame)));
    }
  });

  it('keeps only texts and spanned tags as spanning', () => {
    expect(spanningAnnotations(list).every((a) => a.type === 'text' || a.frameEnd != null)).toBe(
      true,
    );
  });

  it('never answers from an earlier state of the list', () => {
    const before = layer(30);
    expect(annotationById(before, 'b1')).toBeDefined();
    const after = before.filter((a) => a.id !== 'b1');
    expect(annotationById(after, 'b1')).toBeUndefined();
    expect(annotationsOnFrame(after, 7).some((a) => a.id === 'b1')).toBe(false);
  });
});
