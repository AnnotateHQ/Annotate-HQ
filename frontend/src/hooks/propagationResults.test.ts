import { describe, it, expect } from 'vitest';
import {
  findTrackByGroup,
  resolvePropagationIdentity,
  buildPropagatedAnnotations,
  clearTrackForRepropagation,
  commitPropagation,
  outlineOnFrame,
  seedContinuesOwnTrack,
  polygonsOf,
  propagationSeedMembers,
  boxAround,
  isPropagatable,
  pickUpCandidates,
  pickedBoxOutlines,
  pickedIdsOf,
} from './propagationResults';
import type { EditorAnnotation } from '../stores/editor/types';
import type { Point } from '@/lib/geometry';
import type { VideoPropagateResponse } from '../types/ai';

/** Build an editor annotation with sensible defaults for tests. */
function ann(partial: Partial<EditorAnnotation>): EditorAnnotation {
  return {
    id: partial.id ?? crypto.randomUUID(),
    labelId: partial.labelId ?? 'hand',
    labelName: partial.labelName ?? 'Hand',
    labelColor: partial.labelColor ?? '#ff0000',
    frameNumber: partial.frameNumber ?? 0,
    type: partial.type ?? 'polygon',
    geometry: partial.geometry ?? [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
    groupId: partial.groupId ?? null,
    instanceId: partial.instanceId ?? null,
    trackId: partial.trackId ?? null,
    source: partial.source ?? 'propagated',
    visible: partial.visible ?? true,
    createdById: partial.createdById ?? null,
    // Kept when given: a test of corrections needs the link to the original.
    ...(partial.adjudicatesId ? { adjudicatesId: partial.adjudicatesId } : {}),
  };
}

/** A propagated track T1 covering frames 10..40 (the "first run" from frame 10). */
function track(trackId: string, from: number, to: number, over: Partial<EditorAnnotation> = {}) {
  const out: EditorAnnotation[] = [];
  for (let f = from; f <= to; f++) {
    out.push(
      ann({ trackId, frameNumber: f, source: 'propagated', instanceId: 1, groupId: 5, ...over }),
    );
  }
  return out;
}

describe('polygonsOf', () => {
  const tri = [
    [0, 0],
    [1, 0],
    [1, 1],
  ];
  it('prefers the full set of disconnected components', () => {
    expect(polygonsOf({ polygons: [tri, tri], polygon: tri })).toHaveLength(2);
  });
  it('falls back to the single polygon when polygons is absent/empty', () => {
    expect(polygonsOf({ polygon: tri })).toEqual([tri]);
    expect(polygonsOf({ polygons: [], polygon: tri })).toEqual([tri]);
  });
  it('drops degenerate (<3 point) rings and returns [] when nothing is usable', () => {
    expect(polygonsOf({ polygons: [[[0, 0]], tri] })).toEqual([tri]);
    expect(polygonsOf({ polygon: [[0, 0]] })).toEqual([]);
    expect(polygonsOf({})).toEqual([]);
  });
});

describe('findTrackByGroup', () => {
  it('returns the propagated track that has the seed group', () => {
    const anns = track('T1', 10, 40); // groupId 5
    expect(findTrackByGroup(anns, 5, 'hand')).toBe('T1');
  });

  it('returns null for a DIFFERENT group sharing the same frames (must not clear it)', () => {
    // A second hand (group 6) drawn inside the frame range of T1 (group 5) must not match T1,
    // so propagating it never deletes the first hand.
    const anns = track('T1', 10, 40); // group 5
    expect(findTrackByGroup(anns, 6, 'hand')).toBeNull();
  });

  it('returns null when the seed has no group (always a brand-new track)', () => {
    expect(findTrackByGroup(track('T1', 10, 40), null, 'hand')).toBeNull();
  });

  it('ignores other labels and non-propagated annotations', () => {
    const anns = [
      ...track('T1', 10, 40, { labelId: 'foot' }), // group 5 but a different label
      ann({ trackId: 'M1', frameNumber: 30, source: 'manual', groupId: 5 }),
    ];
    expect(findTrackByGroup(anns, 5, 'hand')).toBeNull();
  });
});

describe('resolvePropagationIdentity', () => {
  const alloc = () => ({ groupId: 99, instanceId: 7 });
  const newId = () => 'NEW-UUID';

  it('reuses the seed trackId/instance/group when re-propagating an existing track', () => {
    const anns = track('T1', 10, 40);
    const id = resolvePropagationIdentity(
      anns,
      { trackId: 'T1', instanceId: 1, groupId: 5, labelId: 'hand' },
      alloc,
      newId,
    );
    expect(id.trackId).toBe('T1');
    expect(id.instanceId).toBe(1);
    expect(id.groupId).toBe(5);
    expect(id.replaceTrackId).toBe('T1');
  });

  it('infers the track from the matching group when the seed has no trackId', () => {
    const anns = track('T1', 10, 40); // group 5
    const id = resolvePropagationIdentity(
      anns,
      { trackId: null, instanceId: null, groupId: 5, labelId: 'hand' },
      alloc,
      newId,
    );
    expect(id.trackId).toBe('T1');
    expect(id.replaceTrackId).toBe('T1');
    expect(id.instanceId).toBe(1); // reused from the existing track
  });

  it('does not replace a different group that shares the frames, which would delete its shapes', () => {
    const anns = track('T1', 10, 40); // first hand, group 5
    // A second hand (group 6) seeded inside T1's range must get its own track and clear
    // nothing, so the first hand is kept.
    const id = resolvePropagationIdentity(
      anns,
      { trackId: null, instanceId: 2, groupId: 6, labelId: 'hand' },
      alloc,
      newId,
    );
    expect(id.trackId).toBe('NEW-UUID');
    expect(id.groupId).toBe(6);
    expect(id.replaceTrackId).toBeNull();
  });

  it('mints a fresh identity for a brand-new propagation (nothing to clear)', () => {
    const id = resolvePropagationIdentity(
      [],
      { trackId: null, instanceId: null, groupId: null, labelId: 'hand' },
      alloc,
      newId,
    );
    expect(id.trackId).toBe('NEW-UUID');
    expect(id.instanceId).toBe(7);
    expect(id.groupId).toBe(99);
    expect(id.replaceTrackId).toBeNull();
  });

  it('keeps the seed group/instance for a brand-new propagation of a manual group', () => {
    // A manual disconnected object (group 5, instance 2) propagated for the first
    // time should reuse its own group/instance and only mint a track id, so the
    // seed frame and propagated frames stay one object (not a fresh group).
    const id = resolvePropagationIdentity(
      [],
      { trackId: null, instanceId: 2, groupId: 5, labelId: 'skin' },
      alloc,
      newId,
    );
    expect(id.trackId).toBe('NEW-UUID');
    expect(id.instanceId).toBe(2); // reused, not the allocated 7
    expect(id.groupId).toBe(5); // reused, not the allocated 99
    expect(id.replaceTrackId).toBeNull();
  });
});

describe('clearTrackForRepropagation', () => {
  it('leaves the same object in the next clip alone on a sample of clips', () => {
    const out = clearTrackForRepropagation([...track('T1', 10, 14), ...track('T1', 40, 42)], {
      replaceTrackId: 'T1',
      fromFrame: 11,
      toFrame: 14,
      keepFrame: 11,
    });
    expect(out.map((a) => a.frameNumber)).toEqual([10, 11, 40, 41, 42]);
  });

  it("replaces the final set's built shapes on the track, not only an earlier run's", () => {
    // A built final shape has the source of the annotators' shapes it is made from, often
    // manual or sam2. If a run from one of them kept them, the object would appear twice on
    // every frame.
    const built = track('F1', 10, 20).map((a, i) => ({
      ...a,
      source: i % 2 ? ('sam2' as const) : ('manual' as const),
      isFinal: true,
    }));
    const drawn = track('F1', 10, 20).map((a) => ({
      ...a,
      id: `own-${a.id}`,
      source: 'manual' as const,
    }));
    const out = clearTrackForRepropagation([...built, ...drawn], {
      replaceTrackId: 'F1',
      fromFrame: 15,
      keepFrame: 15,
    });
    expect(out.filter((a) => a.isFinal).map((a) => a.frameNumber)).toEqual([
      10, 11, 12, 13, 14, 15,
    ]);
    // A manual shape that is not final is never replaced.
    expect(out.filter((a) => !a.isFinal)).toHaveLength(drawn.length);
  });

  it('removes only the track tail after the seed frame, keeping earlier frames', () => {
    const anns = track('T1', 10, 40);
    const out = clearTrackForRepropagation(anns, {
      replaceTrackId: 'T1',
      fromFrame: 30,
      keepFrame: 30,
    });
    const frames = out.map((a) => a.frameNumber).sort((x, y) => x - y);
    expect(Math.max(...frames)).toBe(30); // 31..40 gone
    expect(Math.min(...frames)).toBe(10); // 10..29 kept
    expect(frames).toContain(30); // seed frame kept
  });

  it('does not touch independent annotations later in the video', () => {
    const anns = [
      ...track('T1', 10, 40),
      // A separate track the user made much later in the video must be kept.
      ...track('T2', 500, 540),
    ];
    const out = clearTrackForRepropagation(anns, {
      replaceTrackId: 'T1',
      fromFrame: 30,
      keepFrame: 30,
    });
    expect(out.filter((a) => a.trackId === 'T2')).toHaveLength(41);
  });

  it('does not touch manual edits or other labels within the same range', () => {
    const anns = [
      ...track('T1', 10, 40),
      ann({ trackId: 'T1', frameNumber: 35, source: 'manual' }), // manual correction
      ...track('T1', 10, 40, { labelId: 'foot', trackId: 'F1' }),
    ];
    const out = clearTrackForRepropagation(anns, {
      replaceTrackId: 'T1',
      fromFrame: 30,
      keepFrame: 30,
    });
    expect(out.find((a) => a.frameNumber === 35 && a.source === 'manual')).toBeDefined();
    expect(out.filter((a) => a.labelId === 'foot')).toHaveLength(31);
  });

  it('is a no-op when there is no track to replace', () => {
    const anns = track('T1', 10, 40);
    expect(
      clearTrackForRepropagation(anns, { replaceTrackId: null, fromFrame: 30, keepFrame: 30 }),
    ).toBe(anns);
  });

  it("leaves another rater's masks on the same track alone", () => {
    // A reviewer's correction copies the annotator's track id. Re-propagating from it must not
    // remove the annotator's later frames from the reviewer's screen.
    const theirs = track('T1', 10, 40, { createdById: 'annotator' });
    const mine = track('T1', 31, 35, { createdById: 'reviewer' });
    const out = clearTrackForRepropagation([...theirs, ...mine], {
      replaceTrackId: 'T1',
      fromFrame: 30,
      keepFrame: 30,
      isMine: (a) => a.createdById === 'reviewer',
    });
    expect(out.filter((a) => a.createdById === 'annotator')).toHaveLength(31);
    expect(out.filter((a) => a.createdById === 'reviewer')).toHaveLength(0);
  });
});

describe('buildPropagatedAnnotations', () => {
  const identity = { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: null };
  const allocateExtra = () => ({ groupId: 0, instanceId: 0, trackId: 'EXTRA' });
  let counter = 0;
  const makeId = () => `id-${counter++}`;

  const square = (s: number): number[][] => [
    [0, 0],
    [s, 0],
    [s, s],
  ];

  it('shares one group/instance/track across all frames and disconnected parts', () => {
    counter = 0;
    const raw: VideoPropagateResponse = {
      success: true,
      num_frames: 3,
      results: {
        '1': {
          // frame 11 has TWO disconnected components (hand split in two)
          '11': { polygons: [square(2), square(3)] },
          '12': { polygons: [square(2)] },
        },
      },
    };
    const out = buildPropagatedAnnotations(raw, {
      sourceFrame: 10,
      scaleFactor: 1,
      label: { id: 'hand', name: 'Hand', color: '#f00' },
      identity,
      allocateExtra,
      makeId,
    });
    expect(out).toHaveLength(3); // 2 parts at f11 + 1 at f12
    expect(new Set(out.map((a) => a.groupId))).toEqual(new Set([5]));
    expect(new Set(out.map((a) => a.instanceId))).toEqual(new Set([1]));
    expect(new Set(out.map((a) => a.trackId))).toEqual(new Set(['T1']));
    expect(out.every((a) => a.source === 'propagated')).toBe(true);
  });

  it('skips the source frame and scales polygons back to video resolution', () => {
    counter = 0;
    const raw: VideoPropagateResponse = {
      success: true,
      num_frames: 2,
      results: { '1': { '10': { polygons: [square(2)] }, '11': { polygons: [square(2)] } } },
    };
    const out = buildPropagatedAnnotations(raw, {
      sourceFrame: 10,
      scaleFactor: 0.5, // captured at half size → inverse scale ×2
      label: { id: 'hand', name: 'Hand', color: '#f00' },
      identity,
      allocateExtra,
      makeId,
    });
    expect(out).toHaveLength(1); // frame 10 (source) skipped
    expect(out[0]!.frameNumber).toBe(11);
    expect(out[0]!.geometry).toEqual([
      [0, 0],
      [4, 0],
      [4, 4],
    ]);
  });

  it('gives additional SAM2 objects their own identity', () => {
    counter = 0;
    const raw: VideoPropagateResponse = {
      success: true,
      num_frames: 1,
      results: {
        '1': { '11': { polygons: [square(2)] } },
        '2': { '11': { polygons: [square(2)] } },
      },
    };
    const out = buildPropagatedAnnotations(raw, {
      sourceFrame: 10,
      scaleFactor: 1,
      label: { id: 'hand', name: 'Hand', color: '#f00' },
      identity,
      allocateExtra,
      makeId,
    });
    expect(out).toHaveLength(2);
    expect(new Set(out.map((a) => a.trackId))).toEqual(new Set(['T1', 'EXTRA']));
  });

  // Text on a shape, such as "left hand".
  it("gives the seed's text to its object's masks, not to another object's", () => {
    const raw: VideoPropagateResponse = {
      success: true,
      num_frames: 1,
      results: {
        '1': { '11': { polygons: [square(2)] }, '12': { polygons: [square(2)] } },
        '2': { '11': { polygons: [square(2)] } },
      },
    };
    const out = buildPropagatedAnnotations(raw, {
      sourceFrame: 10,
      scaleFactor: 1,
      label: { id: 'hand', name: 'Hand', color: '#f00' },
      identity,
      allocateExtra,
      makeId,
      text: 'left hand',
    });
    expect(out.filter((a) => a.trackId === 'T1').map((a) => a.text)).toEqual([
      'left hand',
      'left hand',
    ]);
    expect(out.find((a) => a.trackId === 'EXTRA')).not.toHaveProperty('text');
  });
});

describe('commitPropagation', () => {
  const newAnn = (frame: number, trackId: string): EditorAnnotation =>
    ann({ frameNumber: frame, trackId, instanceId: 1, groupId: 5, source: 'propagated' });

  it('re-propagating a track: clears the tail and appends, keeping earlier frames', () => {
    const anns = track('T1', 10, 40); // ids are random; seed is the frame-30 one
    const seed = anns.find((a) => a.frameNumber === 30)!;
    const out = commitPropagation(anns, {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: 'T1' },
      seedIds: [seed.id],
      fromFrame: 30,
      keepFrame: 30,
      newAnnotations: [newAnn(31, 'T1'), newAnn(32, 'T1')],
    });
    const t1Frames = out
      .filter((a) => a.trackId === 'T1')
      .map((a) => a.frameNumber)
      .sort((x, y) => x - y);
    expect(t1Frames).toEqual([...Array(21).keys()].map((i) => i + 10).concat([31, 32])); // 10..30, 31, 32
    expect(t1Frames.filter((f) => f === 31)).toHaveLength(1); // old 31..40 gone, only new 31
  });

  // A shape corrected by hand is the person's ('manual'): the run neither replaces it nor adds
  // a second outline of the object beside it.
  it('re-propagating a track keeps a corrected frame as corrected, with nothing added there', () => {
    const anns = track('T1', 10, 40);
    const seed = anns.find((a) => a.frameNumber === 10)!;
    const fixed = { ...anns.find((a) => a.frameNumber === 20)!, source: 'manual' as const };
    const out = commitPropagation(
      anns.map((a) => (a.id === fixed.id ? fixed : a)),
      {
        identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: 'T1' },
        seedIds: [seed.id],
        fromFrame: 10,
        keepFrame: 10,
        newAnnotations: [newAnn(19, 'T1'), newAnn(20, 'T1'), newAnn(21, 'T1')],
      },
    );
    expect(out.filter((a) => a.trackId === 'T1' && a.frameNumber === 20)).toEqual([fixed]);
    expect(
      out.filter((a) => a.trackId === 'T1' && a.frameNumber > 10).map((a) => a.frameNumber),
    ).toEqual([20, 19, 21]);
  });

  it('redraw: a manual seed in the same group (no trackId) rejoins the track', () => {
    // First run T1 covers 10..40 (group 5). User deletes the drifted frame-30 mask
    // and redraws a MANUAL polygon there that is still part of group 5, then
    // re-propagates from it. The group, not the frame, is what rejoins it to T1.
    const base = track('T1', 10, 40).filter((a) => a.frameNumber !== 30);
    const redrawn = ann({
      frameNumber: 30,
      source: 'manual',
      trackId: null,
      instanceId: null,
      groupId: 5,
    });
    const anns = [...base, redrawn];

    // identity resolves to T1 by GROUP (seed has no trackId but shares group 5).
    const identity = resolvePropagationIdentity(
      anns,
      { trackId: null, instanceId: null, groupId: 5, labelId: 'hand' },
      () => ({ groupId: 99, instanceId: 9 }),
      () => 'NEW',
    );
    expect(identity.replaceTrackId).toBe('T1');

    const out = commitPropagation(anns, {
      identity,
      seedIds: [redrawn.id],
      fromFrame: 30,
      keepFrame: 30,
      newAnnotations: [newAnn(31, 'T1')],
    });

    const seedOut = out.find((a) => a.id === redrawn.id)!;
    expect(seedOut.trackId).toBe('T1'); // redrawn seed joined the track
    expect(seedOut.instanceId).toBe(1);
    expect(seedOut.groupId).toBe(5);
    expect(seedOut.source).toBe('manual'); // geometry/label/source untouched
    expect(out.filter((a) => a.trackId === 'T1' && a.frameNumber > 30)).toHaveLength(1); // only new 31
  });

  it('fresh propagation: seed joins the newly minted track, nothing cleared', () => {
    const seed = ann({
      frameNumber: 5,
      source: 'manual',
      trackId: null,
      instanceId: null,
      groupId: null,
    });
    const unrelated = ann({ frameNumber: 99, trackId: 'OTHER', source: 'propagated' });
    const out = commitPropagation([seed, unrelated], {
      identity: { trackId: 'NEW', instanceId: 3, groupId: 7, replaceTrackId: null },
      seedIds: [seed.id],
      fromFrame: 5,
      keepFrame: 5,
      newAnnotations: [newAnn(6, 'NEW')],
    });
    expect(out.find((a) => a.id === seed.id)!.trackId).toBe('NEW');
    expect(out.find((a) => a.id === unrelated.id)).toBeDefined(); // untouched
  });

  it('folds EVERY component of a disconnected seed group into the track', () => {
    // Skin = 3 disconnected manual components at frame 30, sharing group 5.
    const part1 = ann({
      frameNumber: 30,
      source: 'manual',
      groupId: 5,
      instanceId: 2,
      trackId: null,
    });
    const part2 = ann({
      frameNumber: 30,
      source: 'manual',
      groupId: 5,
      instanceId: 2,
      trackId: null,
    });
    const part3 = ann({
      frameNumber: 30,
      source: 'manual',
      groupId: 5,
      instanceId: 2,
      trackId: null,
    });
    const out = commitPropagation([part1, part2, part3], {
      identity: { trackId: 'T9', instanceId: 2, groupId: 5, replaceTrackId: null },
      seedIds: [part1.id, part2.id, part3.id],
      fromFrame: 30,
      keepFrame: 30,
      newAnnotations: [newAnn(31, 'T9')],
    });
    // All three seed components now have the track id (one object).
    for (const id of [part1.id, part2.id, part3.id]) {
      expect(out.find((a) => a.id === id)!.trackId).toBe('T9');
    }
  });
});

describe('seedContinuesOwnTrack', () => {
  it("continues the caller's own track", () => {
    const seed = ann({ trackId: 'T1', createdById: 'me' });
    expect(seedContinuesOwnTrack(seed, 'T1', [seed], 'me')).toBe(true);
  });

  it("starts a new track from somebody else's shape", () => {
    const seed = ann({ trackId: 'T1', createdById: 'them' });
    expect(seedContinuesOwnTrack(seed, 'T1', [seed], 'me')).toBe(false);
  });

  it("starts a new track from one's own correction that still has their track id", () => {
    const theirs = ann({ trackId: 'T1', createdById: 'them' });
    const fork = ann({ trackId: 'T1', createdById: 'me', adjudicatesId: theirs.id });
    expect(seedContinuesOwnTrack(fork, 'T1', [theirs, fork], 'me')).toBe(false);
  });

  it('starts a new track from a correction with no track of its own', () => {
    // Its group number belongs to the corrected shape's author. Matched against the reviewer's
    // own tracks, it could pick up a track made for another annotator's object with the same
    // number, and the run would clear that track.
    const mine = track('TR1', 11, 20, { createdById: 'me', groupId: 1 });
    const theirs = ann({ createdById: 'a2', groupId: 1, frameNumber: 40 });
    const fork = ann({ createdById: 'me', groupId: 1, frameNumber: 40, adjudicatesId: theirs.id });
    expect(seedContinuesOwnTrack(fork, null, [...mine, theirs, fork], 'me')).toBe(false);
  });

  it('continues the track a correction was given by its first run', () => {
    const theirs = ann({ createdById: 'a2', frameNumber: 40 });
    const fork = ann({
      createdById: 'me',
      frameNumber: 40,
      adjudicatesId: theirs.id,
      trackId: 'TR2',
    });
    const run = track('TR2', 41, 50, { createdById: 'me' });
    expect(seedContinuesOwnTrack(fork, 'TR2', [theirs, fork, ...run], 'me')).toBe(true);
  });
});

// Propagating from a box turns the box into SAM2's outline on its frame, as Track does.
// Propagating from an outline keeps the drawn outline.
describe('commitPropagation from a box', () => {
  const ring: Point[] = [
    [10, 10],
    [40, 10],
    [40, 40],
    [10, 40],
  ];
  const identity = { trackId: 'T9', instanceId: 2, groupId: 7, replaceTrackId: null };

  it("replaces the box with SAM2's outline, keeping the same annotation id", () => {
    const box = ann({
      id: 'box-1',
      frameNumber: 5,
      type: 'bounding_box',
      source: 'detected',
      confidence: 0.8,
      geometry: [
        [8, 8],
        [42, 42],
      ],
    });
    const out = commitPropagation([box], {
      identity,
      seedIds: ['box-1'],
      fromFrame: 5,
      keepFrame: 5,
      newAnnotations: [],
      seedOutline: [ring],
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 'box-1',
      frameNumber: 5,
      type: 'polygon',
      geometry: ring,
      source: 'sam2',
      confidence: null,
      trackId: 'T9',
      groupId: 7,
    });
  });

  it('leaves an outline drawn as it is', () => {
    const drawn = ann({ id: 'p-1', frameNumber: 5, source: 'manual' });
    const out = commitPropagation([drawn], {
      identity,
      seedIds: ['p-1'],
      fromFrame: 5,
      keepFrame: 5,
      newAnnotations: [],
      seedOutline: [ring],
    });
    expect(out[0]).toMatchObject({ id: 'p-1', type: 'polygon', source: 'manual' });
    expect(out[0]!.geometry).not.toEqual(ring);
  });

  it('reads the outline on the seed frame, in annotation coordinates', () => {
    const raw = {
      results: {
        '1': {
          '5': {
            polygon: [
              [20, 20],
              [80, 20],
              [80, 80],
            ],
          },
          '6': {},
        },
      },
    } as unknown as VideoPropagateResponse;
    expect(outlineOnFrame(raw, 5, 2)).toEqual([
      [
        [10, 10],
        [40, 10],
        [40, 40],
      ],
    ]);
    expect(outlineOnFrame(raw, 9, 2)).toEqual([]);
  });
});

describe("commitPropagation leaves other raters' masks alone", () => {
  it('passes isMine through to the clearing', () => {
    const theirs = track('T1', 10, 40, { createdById: 'annotator' });
    const seed = ann({ id: 'seed', frameNumber: 30, trackId: 'T1', createdById: 'reviewer' });
    const out = commitPropagation([...theirs, seed], {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: 'T1' },
      seedIds: ['seed'],
      fromFrame: 30,
      keepFrame: 30,
      newAnnotations: [],
      isMine: (a) => a.createdById === 'reviewer',
    });
    expect(out.filter((a) => a.createdById === 'annotator')).toHaveLength(31);
  });

  it("joins only the caller's own seed pieces to the new track", () => {
    // A reviewer propagating from a group that contains an annotator's piece must not retag
    // that piece onto the reviewer's track.
    const mine = ann({ id: 'mine', frameNumber: 30, createdById: 'reviewer', trackId: null });
    const theirs = ann({ id: 'theirs', frameNumber: 30, createdById: 'annotator', trackId: 'A' });
    const out = commitPropagation([mine, theirs], {
      identity: { trackId: 'NEW', instanceId: 2, groupId: 9, replaceTrackId: null },
      seedIds: ['mine', 'theirs'],
      fromFrame: 30,
      keepFrame: 30,
      newAnnotations: [],
      isMine: (a) => a.createdById === 'reviewer',
    });
    expect(out.find((a) => a.id === 'mine')!.trackId).toBe('NEW');
    const kept = out.find((a) => a.id === 'theirs')!;
    expect([kept.trackId, kept.groupId]).toEqual(['A', theirs.groupId]);
  });
});

describe('propagationSeedMembers', () => {
  const tri = [
    [0, 0],
    [4, 0],
    [4, 4],
  ] as Point[];
  // ann() keeps only the fields it knows; the correction link is set here.
  const piece = (id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation => ({
    ...ann({ id, type: 'polygon', geometry: tri, frameNumber: 7, groupId: 1, ...over }),
    adjudicatesId: over.adjudicatesId ?? null,
  });

  it("seeds the clicked author's object, with a corrected piece replaced by its correction", () => {
    const a = piece('a', { createdById: 'rater' });
    const b = piece('b', { createdById: 'rater' });
    const fix = piece('fix', { createdById: 'me', adjudicatesId: 'a' });
    const other = piece('other', { createdById: 'someone' }); // same number, other rater
    const ids = propagationSeedMembers([a, b, fix, other], b, 'me').map((m) => m.id);
    expect(ids.sort()).toEqual(['b', 'fix']);
  });

  it("prefers the caller's own correction when there are several", () => {
    const a = piece('a', { createdById: 'rater' });
    const theirs = piece('theirs', { createdById: 'rev2', adjudicatesId: 'a' });
    const mine = piece('mine', { createdById: 'me', adjudicatesId: 'a' });
    expect(propagationSeedMembers([a, theirs, mine], a, 'me').map((m) => m.id)).toEqual(['mine']);
  });

  it('propagates a clicked correction on its own', () => {
    const a = piece('a', { createdById: 'rater' });
    const fix = piece('fix', { createdById: 'me', adjudicatesId: 'a' });
    expect(propagationSeedMembers([a, fix], fix, 'me').map((m) => m.id)).toEqual(['fix']);
  });
});

describe('re-propagating when a correction is involved', () => {
  it("continues the author's track although a reviewer's correction has its id", () => {
    // A saved correction can still have the track id of the shape it corrects.
    const seed = ann({ id: 'seed', frameNumber: 0, trackId: 'T', createdById: 'author' });
    const fix = {
      ...ann({ id: 'fix', frameNumber: 40, trackId: 'T', createdById: 'reviewer' }),
      adjudicatesId: 'x',
    };
    expect(seedContinuesOwnTrack(seed, 'T', [seed, fix], 'author')).toBe(true);
    // Another rater's real (uncorrected) shape on the track still counts.
    const theirs = ann({ id: 'theirs', frameNumber: 41, trackId: 'T', createdById: 'other' });
    expect(seedContinuesOwnTrack(seed, 'T', [seed, theirs], 'author')).toBe(false);
  });

  it("never swaps the caller's own piece for somebody else's correction", () => {
    const tri = [
      [0, 0],
      [4, 0],
      [4, 4],
    ] as Point[];
    const mine = ann({ id: 'mine', type: 'polygon', geometry: tri, groupId: 1, createdById: 'me' });
    const fix = {
      ...ann({ id: 'fix', type: 'polygon', geometry: tri, groupId: 1, createdById: 'rev' }),
      adjudicatesId: 'mine',
    };
    expect(propagationSeedMembers([mine, fix], mine, 'me').map((m) => m.id)).toEqual(['mine']);
  });
});

/**
 * A square drawn with the rectangle tool is a box. Propagating it seeds SAM2
 * with the box, and writes what SAM2 tracked as polygons, like any other run.
 */
describe('box propagation', () => {
  const identity = { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: null };
  const allocateExtra = () => ({ groupId: 0, instanceId: 0, trackId: 'EXTRA' });

  it('writes every piece SAM2 found as a polygon, scaled back, never a box', () => {
    let n = 0;
    const raw: VideoPropagateResponse = {
      success: true,
      num_frames: 2,
      results: {
        '1': {
          '11': {
            polygons: [
              [
                [1, 1],
                [3, 1],
                [3, 2],
              ],
              [
                [5, 4],
                [6, 4],
                [6, 6],
              ],
            ],
          },
          '12': {},
        },
      },
    };
    const out = buildPropagatedAnnotations(raw, {
      sourceFrame: 10,
      scaleFactor: 0.5,
      label: { id: 'sq', name: 'Square', color: '#f00' },
      identity,
      allocateExtra,
      makeId: () => `id-${n++}`,
    });
    // SAM2 found nothing on frame 12, so nothing is written there.
    expect(out.map((a) => [a.frameNumber, a.type])).toEqual([
      [11, 'polygon'],
      [11, 'polygon'],
    ]);
    expect(out[0]!.geometry).toEqual([
      [2, 2],
      [6, 2],
      [6, 4],
    ]);
    expect(out.every((a) => a.trackId === 'T1')).toBe(true);
  });

  it('a box seeds alone, without the rest of its group', () => {
    const box = ann({
      id: 'box',
      type: 'bounding_box',
      groupId: 3,
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    });
    const piece = ann({ id: 'piece', groupId: 3 });
    expect(propagationSeedMembers([box, piece], box, undefined).map((m) => m.id)).toEqual(['box']);
  });

  it('can propagate polygons and boxes, not points or flat boxes', () => {
    expect(isPropagatable(ann({}))).toBe(true);
    expect(
      isPropagatable(
        ann({
          type: 'bounding_box',
          geometry: [
            [0, 0],
            [4, 0],
            [4, 4],
            [0, 4],
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isPropagatable(
        ann({
          type: 'bounding_box',
          geometry: [
            [0, 0],
            [4, 0],
            [4, 0],
            [0, 0],
          ],
        }),
      ),
    ).toBe(false);
    expect(isPropagatable(ann({ type: 'point', geometry: [[1, 1]] }))).toBe(false);
  });

  it('boxAround is null for nothing', () => {
    expect(boxAround([])).toBeNull();
  });
});

describe('shapes taken on the way', () => {
  const run = {
    labelId: 'hand',
    frames: [10, 11, 12, 13, 14, 15],
    seedFrame: 10,
    seedIds: ['seed'],
    trackIds: ['T1', null],
    max: 2000,
  };

  it("sends the person's drawn outlines of the label on the run's other frames, one per object", () => {
    const own = [
      ann({ id: 'seed', frameNumber: 10, source: 'manual' }),
      ann({ id: 'a1', frameNumber: 12, source: 'manual', groupId: 3 }),
      ann({ id: 'a2', frameNumber: 12, source: 'manual', groupId: 3 }),
      ann({ id: 'b', frameNumber: 12, source: 'sam2', groupId: 4 }),
      ann({ id: 'c', frameNumber: 14, source: 'manual', trackId: 'T1' }),
    ];
    const got = pickUpCandidates(own, run);
    expect(got.map((c) => [c.frame, c.ids])).toEqual([
      [12, ['a1', 'a2']],
      [12, ['b']],
      [14, ['c']],
    ]);
    expect(got[0]!.polygons).toHaveLength(2);
  });

  it('leaves out shapes made by Propagate or tracking, other labels, other objects and other frames', () => {
    const own = [
      ann({ id: 'made', frameNumber: 12, source: 'propagated' }),
      ann({ id: 'label', frameNumber: 12, source: 'manual', labelId: 'tool' }),
      ann({ id: 'other', frameNumber: 12, source: 'manual', trackId: 'T2' }),
      ann({ id: 'outside', frameNumber: 30, source: 'manual' }),
      ann({ id: 'here', frameNumber: 10, source: 'manual' }),
    ];
    expect(pickUpCandidates(own, run)).toEqual([]);
  });

  // As in a Track run, a box (drawn or found by the detector) is taken too: SAM2 is given it as
  // a box prompt. An object's boxes on a frame are one candidate, its outlines another.
  it('sends boxes, drawn or detected, as candidates of their own', () => {
    const box = (id: string, frameNumber: number, source: EditorAnnotation['source']) =>
      ann({ id, frameNumber, source, type: 'bounding_box', groupId: 4 });
    const own = [
      ann({ id: 'a', frameNumber: 12, source: 'manual', groupId: 4 }),
      box('b', 12, 'manual'),
      box('c', 14, 'detected'),
      box('made', 13, 'propagated'),
    ];
    const got = pickUpCandidates(own, run);
    expect(got.map((c) => [c.frame, c.ids, !!c.box])).toEqual([
      [12, ['a'], false],
      [12, ['b'], true],
      [14, ['c'], true],
    ]);
  });

  it('keeps those nearest the seed frame when there are too many', () => {
    const own = [11, 12, 13, 14, 15].map((f) =>
      ann({ id: `s${f}`, frameNumber: f, source: 'manual' }),
    );
    const got = pickUpCandidates(own, { ...run, max: 2 });
    expect(got.map((c) => c.frame)).toEqual([11, 12]);
  });

  it('reads which candidate of a frame was taken', () => {
    const candidates = [
      { frame: 12, ids: ['a1', 'a2'], polygons: [] },
      { frame: 12, ids: ['b'], polygons: [] },
      { frame: 14, ids: ['c'], polygons: [] },
    ];
    expect(pickedIdsOf(candidates, { '12': 1, '14': 0 })).toEqual(['b', 'c']);
    expect(pickedIdsOf(candidates, undefined)).toEqual([]);
  });

  it('a shape taken joins the track and the run adds nothing on its frame', () => {
    const seed = ann({ id: 'seed', frameNumber: 10, source: 'manual' });
    const taken = ann({ id: 'taken', frameNumber: 12, source: 'manual', groupId: 9 });
    const newAnn = (frame: number) =>
      ann({ frameNumber: frame, trackId: 'T1', instanceId: 1, groupId: 5, source: 'propagated' });
    const out = commitPropagation([seed, taken], {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: null },
      seedIds: ['seed'],
      pickedIds: ['taken'],
      fromFrame: 10,
      keepFrame: 10,
      newAnnotations: [newAnn(11), newAnn(12), newAnn(13)],
    });
    expect(out.find((a) => a.id === 'taken')).toMatchObject({
      trackId: 'T1',
      groupId: 5,
      instanceId: 1,
      source: 'manual',
    });
    expect(out.filter((a) => a.frameNumber === 12).map((a) => a.id)).toEqual(['taken']);
    expect(out.filter((a) => a.trackId === 'T1').map((a) => a.frameNumber)).toEqual([
      10, 12, 11, 13,
    ]);
  });

  it("a box taken on the way becomes SAM2's outline on its frame, as in a Track run", () => {
    const ring: Point[] = [
      [10, 10],
      [40, 10],
      [40, 40],
    ];
    const seed = ann({ id: 'seed', frameNumber: 10, source: 'manual' });
    const taken = ann({ id: 'taken', frameNumber: 12, source: 'manual', type: 'bounding_box' });
    // A box the run did not take stays a box.
    const other = ann({ id: 'other', frameNumber: 14, source: 'detected', type: 'bounding_box' });
    const newAnn = (frame: number) =>
      ann({ frameNumber: frame, trackId: 'T1', instanceId: 1, groupId: 5, source: 'propagated' });
    const out = commitPropagation([seed, taken, other], {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: null },
      seedIds: ['seed'],
      pickedIds: ['taken'],
      fromFrame: 10,
      keepFrame: 10,
      newAnnotations: [newAnn(11), newAnn(12), newAnn(13), newAnn(14)],
      pickedOutlines: new Map([
        ['taken', [ring]],
        ['other', [ring]],
      ]),
    });
    expect(out.find((a) => a.id === 'taken')).toMatchObject({
      type: 'polygon',
      geometry: ring,
      source: 'sam2',
      trackId: 'T1',
      groupId: 5,
      instanceId: 1,
    });
    expect(out.filter((a) => a.frameNumber === 12).map((a) => a.id)).toEqual(['taken']);
    expect(out.find((a) => a.id === 'other')).toMatchObject({ type: 'bounding_box' });
    // The seed stays as drawn.
    expect(out.find((a) => a.id === 'seed')).toMatchObject({ type: 'polygon', source: 'manual' });
  });

  it('a box taken where SAM2 found nothing stays a box of the track', () => {
    const seed = ann({ id: 'seed', frameNumber: 10, source: 'manual' });
    const taken = ann({ id: 'taken', frameNumber: 12, source: 'manual', type: 'bounding_box' });
    const out = commitPropagation([seed, taken], {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: null },
      seedIds: ['seed'],
      pickedIds: ['taken'],
      fromFrame: 10,
      keepFrame: 10,
      newAnnotations: [],
      pickedOutlines: new Map([['taken', []]]),
    });
    expect(out.find((a) => a.id === 'taken')).toMatchObject({
      type: 'bounding_box',
      trackId: 'T1',
    });
  });

  it('reads the outline of each box taken on its frame, one box per frame', () => {
    const raw = {
      results: {
        '1': {
          '12': {
            polygon: [
              [20, 20],
              [80, 20],
              [80, 80],
            ],
          },
        },
      },
    } as unknown as VideoPropagateResponse;
    const box = (id: string) =>
      ann({ id, frameNumber: 12, source: 'manual', type: 'bounding_box' });
    const outline = ann({ id: 'o', frameNumber: 12, source: 'manual' });
    const got = pickedBoxOutlines([box('b1'), box('b2'), outline], ['b1', 'b2', 'o'], raw, 2);
    expect([...got.keys()]).toEqual(['b1']);
    expect(got.get('b1')).toEqual([
      [
        [10, 10],
        [40, 10],
        [40, 40],
      ],
    ]);
  });

  it('a final-set shape taken on the way is not cleared with the track it continues', () => {
    const old = track('T1', 10, 14).map((a) => ({ ...a, isFinal: true }));
    const taken = {
      ...old.find((a) => a.frameNumber === 12)!,
      id: 'taken',
      source: 'manual' as const,
    };
    const anns = old.map((a) => (a.frameNumber === 12 ? taken : a));
    const seed = anns.find((a) => a.frameNumber === 10)!;
    const newAnn = (frame: number) => ({
      ...ann({ frameNumber: frame, trackId: 'T1', instanceId: 1, groupId: 5 }),
      isFinal: true,
    });
    const out = commitPropagation(anns, {
      identity: { trackId: 'T1', instanceId: 1, groupId: 5, replaceTrackId: 'T1' },
      seedIds: [seed.id],
      pickedIds: ['taken'],
      fromFrame: 10,
      keepFrame: 10,
      newAnnotations: [newAnn(11), newAnn(12), newAnn(13)],
    });
    expect(out.filter((a) => a.frameNumber === 12).map((a) => a.id)).toEqual(['taken']);
    expect(out.filter((a) => a.frameNumber === 14)).toEqual([]);
  });
});
