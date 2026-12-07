import { describe, expect, it } from 'vitest';
import {
  framesLeft,
  heldFrames,
  pausedHover,
  runLine,
  runModelLine,
  runPercent,
  shapesLeftToSee,
  stopLoses,
  stretchesLeft,
  unseenFinalTrackedMessage,
  unseenTrackedMessage,
} from './trackingRun';
import { namingFor } from './frameNaming';
import type { EditorAnnotation } from '../stores/editor/types';
import type { TrackingRun } from '../api/tracking';

const ann = (frameNumber: number, over: Partial<EditorAnnotation> = {}) =>
  ({
    id: `a${frameNumber}`,
    labelId: 'car',
    frameNumber,
    type: 'polygon',
    geometry: [
      [0, 0],
      [5, 0],
      [5, 5],
    ],
    source: 'propagated',
    createdById: 'me',
    ...over,
  }) as EditorAnnotation;

describe('framesLeft', () => {
  const object = { id: 'o1', label_id: 'car' };
  const runs = [
    [0, 4, 1],
    [10, 20, 5],
  ];

  it('counts the frames of its shapes the person does not have yet', () => {
    const held = heldFrames([ann(1, { trackId: 'o1' }), ann(15, { trackId: 'o1' })], 'me');
    expect(framesLeft(object, runs, held, new Set())).toEqual({ left: 6, first: 0 });
  });

  it('counts a keyframe they drew, and a shape they deleted, as done', () => {
    const held = heldFrames(
      [
        ann(0, { source: 'manual' }),
        ann(1, { trackId: 'o1' }),
        ann(2, { trackId: 'o1' }),
        ann(3, { trackId: 'o1' }),
        // Someone else's, and one of another object: not theirs of it.
        ann(4, { trackId: 'o1', createdById: 'other' }),
        ann(10, { trackId: 'o2' }),
      ],
      'me',
    );
    const declined = new Set(['o1:4', 'o1:10', 'o1:15', 'o1:20']);
    expect(framesLeft(object, runs, held, declined)).toEqual({ left: 0, first: null });
    expect(framesLeft(object, runs, held, new Set())).toEqual({ left: 4, first: 4 });
  });
});

describe('stretchesLeft', () => {
  it('gives what is left to see as stretches, each frame up to the next tracked frame', () => {
    const held = heldFrames([ann(2, { trackId: 'o1' }), ann(15, { trackId: 'o1' })], 'me');
    const object = { id: 'o1', label_id: 'car' };
    expect(
      stretchesLeft(
        object,
        [
          [0, 4, 1],
          [10, 20, 5],
        ],
        held,
        new Set(['o1:4']),
      ),
    ).toEqual([
      [0, 1],
      [3, 3],
      [10, 14],
      [20, 20],
    ]);
  });
});

describe('runLine', () => {
  const run = (over: Partial<TrackingRun>) =>
    ({ status: 'running', frames_done: 50, frames_total: 200, ...over }) as TrackingRun;

  it('says where a run is, in a few words', () => {
    expect(runLine(run({ status: 'queued' }))).toBe('Waiting to start…');
    expect(runLine(run({ phase: 'tidying' }))).toBe('Checking the result…');
    expect(runLine(run({ status: 'done' }))).toMatch(/^Done\./);
    expect(runPercent(run({}))).toBe(25);
    // The chunk under way counts too, so a one-chunk run does not show 0% until done.
    expect(runPercent(run({ chunk_done: 50 }))).toBe(50);
    expect(runPercent(run({ chunk_done: 500 }))).toBe(100);
  });

  // Runs take turns person by person, so one person's many runs cannot delay everyone else.
  it('says when it takes turns with other runs', () => {
    expect(runLine(run({ status: 'queued', turns_with: 1 }))).toBe(
      'Waiting for its turn: 1 other run',
    );
    expect(runLine(run({ turns_with: 2 }))).toBe('Tracking, taking turns with 2 other runs');
  });

  // The time left from the server includes the turns of every run.
  it('says the time left, its turns with the others included', () => {
    expect(runLine(run({ seconds_left: 750 }))).toBe('Tracking, about 13 minutes left');
    expect(runLine(run({ turns_with: 2, seconds_left: 1800 }))).toBe(
      'Tracking, taking turns with 2 other runs, about 30 minutes left',
    );
    expect(runLine(run({ seconds_left: null }))).toBe('Tracking…');
  });

  it('says when a run waiting gets its turn', () => {
    const waiting = { status: 'queued', turns_with: 3, starts_in: 480 } as const;
    expect(runLine(run({ ...waiting, frames_done: 0 }))).toBe(
      'Waiting for its turn: 3 other runs, starts in about 8 minutes',
    );
    // Stopped and resumed: it goes on from where it was.
    expect(runLine(run(waiting))).toBe(
      'Waiting for its turn: 3 other runs, goes on in about 8 minutes',
    );
    expect(runLine(run({ ...waiting, starts_in: null }))).toBe(
      'Waiting for its turn: 3 other runs',
    );
  });
  // It said "Tracking, about 2 minutes left" while the run waited behind a
  // Propagate in the AI service, and the top bar "Waiting: 1 ahead of you".
  it('says what the top bar says while the run waits in the AI service', () => {
    expect(runLine(run({ ai_ahead: 1, seconds_left: 120 }))).toBe('Waiting: 1 ahead of you');
    expect(runLine(run({ ai_ahead: 0, seconds_left: 120 }))).toBe('Tracking, about 2 minutes left');
    expect(runLine(run({ status: 'done', ai_ahead: 1 }))).toMatch(/^Done\./);
  });
});

describe('runModelLine', () => {
  const run = (label_models: TrackingRun['label_models']) => ({ label_models }) as TrackingRun;
  const names: Record<string, string> = { l1: 'Tool', l2: 'Gauze' };
  const line = (r: TrackingRun, tracks: string[]) =>
    runModelLine(r, tracks, (id) => names[id]!, 'base SAM2, Small');

  it('names each label run with a fine-tuned model, and the base one for the rest', () => {
    const r = run({ l1: { id: 'm1', name: 'Tool L' } });
    expect(line(r, ['l1', 'l2'])).toBe(
      'Model: Tool with the fine-tuned “Tool L”. Other labels with base SAM2, Small.',
    );
    // Every label it tracks has its model: no "other labels".
    expect(line(r, ['l1'])).toBe('Model: Tool with the fine-tuned “Tool L”.');
  });

  it('names SurgiSAM2 for a label run with it', () => {
    const r = run({ l1: { base: 'surgisam2' } });
    expect(line(r, ['l1', 'l2'])).toBe(
      'Model: Tool with SurgiSAM2. Other labels with base SAM2, Small.',
    );
  });

  it("names a label's own size of the base model, unless it is the workspace's", () => {
    const r = run({ l1: { base: 'large' }, l2: { base: 'small' } });
    expect(line(r, ['l1', 'l2'])).toBe(
      'Model: Tool with base SAM2, Large. Other labels with base SAM2, Small.',
    );
    expect(line(r, ['l2'])).toBe('Model: base SAM2, Small.');
  });

  it('says the base model when the run took no fine-tuned one', () => {
    expect(line(run({}), ['l1'])).toBe('Model: base SAM2, Small.');
  });

  it('gives no line for a run that recorded no models', () => {
    expect(line(run(null), ['l1'])).toBeNull();
    expect(line(run(undefined), ['l1'])).toBeNull();
  });

  // A run on all labels records the model of every label paired in the
  // workspace, and the line named "Gauze" for a person who drew only Tool.
  it('names only the labels the run tracks for the person', () => {
    const r = run({ l2: { id: 'm2', name: 'Gauze L' } });
    expect(line(r, ['l1'])).toBe('Model: base SAM2, Small.');
    const both = run({ l1: { id: 'm1', name: 'Tool L' }, l2: { id: 'm2', name: 'Gauze L' } });
    expect(line(both, ['l1'])).toBe('Model: Tool with the fine-tuned “Tool L”.');
  });

  it('gives no line while the labels it tracks are not known', () => {
    expect(line(run({ l1: { id: 'm1', name: 'Tool L' } }), [])).toBeNull();
  });
});

describe('stopLoses', () => {
  const run = (over: Partial<TrackingRun>) =>
    ({
      phase: 'forward',
      frontier: 99,
      frames_done: 100,
      chunk_models_left: 1,
      chunk_last_frame: 199,
      ...over,
    }) as TrackingRun;
  const frames = namingFor('video');

  it('says which frames a Stop would lose, from the frame after the last finished', () => {
    expect(stopLoses(run({}), frames)).toBe(
      'Frames 100 to 199 are not finished for every label yet, so they will not be kept.',
    );
    expect(stopLoses(run({ chunk_last_frame: 100 }), frames)).toBe(
      'Frame 100 is not finished for every label yet, so it will not be kept.',
    );
  });

  // A run started from its first drawn frame (760) with From left empty said
  // "Frames 0 to 820": before its first part is stored, its start and its
  // frontier are not where it works.
  it('names no frames before the first part is stored', () => {
    expect(
      stopLoses(
        run({ start_frame: 0, frontier: -1, frames_done: 0, chunk_last_frame: 820 }),
        frames,
      ),
    ).toBe('The part under way is not finished for every label yet, so it will not be kept.');
  });

  it('names slices from 1 on a CT scan', () => {
    expect(stopLoses(run({}), namingFor('ct'))).toBe(
      'Slices 101 to 200 are not finished for every label yet, so they will not be kept.',
    );
  });

  it('loses nothing on the last model, with one model, or from a server that does not say', () => {
    expect(stopLoses(run({ chunk_models_left: 0 }), frames)).toBeNull();
    expect(stopLoses(run({ chunk_models_left: undefined }), frames)).toBeNull();
  });

  it('says the part under way when its frames are not known', () => {
    expect(stopLoses(run({ chunk_last_frame: null }), frames)).toBe(
      'The part under way is not finished for every label yet, so it will not be kept.',
    );
  });
});

describe('the tracked shapes a person has not seen yet', () => {
  const object = { id: 'o1', label_id: 'car', owner_id: 'me' };
  const mine = (frame: number) => ann(frame, { trackId: 'o1' });

  it('counts the frames of their own objects they have no shape on', () => {
    const frames = { o1: [[10, 14, 1]] };
    expect(shapesLeftToSee([object], frames, [mine(10), mine(12)], 'me', new Set())).toBe(3);
    expect(shapesLeftToSee([{ ...object, owner_id: 'other' }], frames, [], 'me', new Set())).toBe(
      0,
    );
  });

  it('is unknown while the tracked frames are not loaded', () => {
    expect(shapesLeftToSee([object], null, [], 'me', new Set())).toBeNull();
  });

  // An object can have two shapes on one frame: the count is of frames, as the
  // Track panel's "left to see".
  it('says on how many frames or slices', () => {
    expect(unseenTrackedMessage(1, namingFor('video'))).toMatch(
      /^Your tracked shapes on 1 frame you have not looked at are not in your annotations yet/,
    );
    expect(unseenTrackedMessage(94, namingFor('ct'))).toMatch(
      /^Your tracked shapes on 94 slices you have not looked at .* go through those slices, or press the check mark/,
    );
  });
});

describe('the tracked shapes of the final set not in it yet', () => {
  const finalObject = { id: 'f1', label_id: 'car', owner_id: 'me', is_final: true };
  const own = { id: 'o1', label_id: 'car', owner_id: 'me' };
  const frames = { f1: [[10, 14, 1]], o1: [[10, 14, 1]] };
  const finalRow = (frame: number, over: Partial<EditorAnnotation> = {}) =>
    ann(frame, { isFinal: true, ...over });

  it("counts the final set's objects only, from the final set's shapes", () => {
    const rows = [
      finalRow(10, { trackId: 'f1' }),
      // A shape of the user's own layer does not count for the final set.
      ann(11, { trackId: 'f1' }),
    ];
    expect(shapesLeftToSee([finalObject, own], frames, rows, 'me', new Set(), true)).toBe(4);
    // Outside the final set, only the own object counts, and the shapes tied
    // to the final set's object are not its.
    expect(shapesLeftToSee([finalObject, own], frames, rows, 'me', new Set())).toBe(5);
    expect(shapesLeftToSee([finalObject, own], frames, [], 'me', new Set(), true)).toBe(5);
  });

  // A final shape built from the annotators' work keeps their source and
  // track: it is drawn there, and the tracked shape on its frame is never
  // added.
  it("counts a built shape with an annotator's track as drawn", () => {
    const built = finalRow(12, { trackId: 'annotators', source: 'propagated', built: true });
    const have = heldFrames([built], 'me', true, [finalObject]);
    expect(have.drawnByLabel.get('car')).toEqual(new Set([12]));
    expect(framesLeft(finalObject, frames.f1, have, new Set()).left).toBe(4);
    // An accepted shape of the final set's object counts for that object.
    const accepted = finalRow(13, { trackId: 'f1', source: 'propagated' });
    const both = heldFrames([built, accepted], 'me', true, [finalObject]);
    expect(both.byTrack.get('f1')).toEqual(new Set([13]));
    expect(framesLeft(finalObject, frames.f1, both, new Set()).left).toBe(3);
  });

  it('asks before approving, in plain words', () => {
    expect(unseenFinalTrackedMessage(3, namingFor('video'))).toBe(
      'Tracked shapes on 3 frames you have not looked at are not in the final set yet, so the ' +
        'approval and the exports leave them out. To add them, go through those frames, or ' +
        'press the check mark of each object in the Track panel.',
    );
    expect(unseenFinalTrackedMessage(1, namingFor('ct'))).toMatch(/^Tracked shapes on 1 slice /);
  });

  it('says a finished run is done, with nothing more', () => {
    const run = (over: Partial<TrackingRun>) =>
      ({ status: 'done', frames_done: 50, frames_total: 50, ...over }) as TrackingRun;
    expect(runLine(run({ status: 'done', is_final: true }))).toBe('Done.');
    expect(runLine(run({ status: 'done' }))).toBe('Done.');
  });
});

describe('pausedHover', () => {
  it('says when a run paused for people using AI goes on, and nothing for other lines', () => {
    expect(pausedHover('Paused: you and 1 other person are using AI Segment or Propagate')).toBe(
      'Paused: you and 1 other person are using AI Segment or Propagate. It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.',
    );
    expect(pausedHover('Waiting for the AI service.')).toBeUndefined();
    expect(pausedHover(null)).toBeUndefined();
  });
});
