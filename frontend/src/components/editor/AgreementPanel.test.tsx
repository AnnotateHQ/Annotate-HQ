import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AgreementPanel from './AgreementPanel';
import { useScanStore } from '../../stores/editor/scanStore';
import { usePlaybackStore } from '../../stores/editor';
import type { AgreementResult } from '../../api/agreement';

const result: AgreementResult = {
  annotator_count: 2,
  annotators: [
    { id: 'a1', full_name: 'Ann', annotation_count: 4 },
    { id: 'a2', full_name: 'Bo', annotation_count: 3 },
  ],
  frame_count: 8,
  tag_agreement: {
    same_events: null,
    tagged_frames: 0,
    same_events_frames: 0,
    same_events_shared: null,
    shared_tagged_frames: 0,
    same_events_shared_frames: null,
    cohens_kappa: null,
    fleiss_kappa: null,
    gwet_ac1: null,
  },
  spatial_agreement: {
    mean_iou: 0.8,
    mean_iou_all: 0.8,
    per_frame: {},
    frames_compared: 1,
    frames_one_annotator: 0,
    frames_some_empty: 0,
    one_annotator_ranges: [],
    some_empty_ranges: [],
  },
  per_frame_agreement: {},
  overall_agreement: null,
};

/** Like the video of the real annotation test: shapes on frames 100 to 200
 *  of a long video, frames 100, 130 and 160 compared, 170 to 200 drawn by
 *  Ann alone, and phases over the whole video. */
const video: AgreementResult = {
  ...result,
  frame_count: 77_576,
  tag_agreement: {
    same_events: 0.9597,
    tagged_frames: 77_576,
    same_events_frames: 74_451,
    same_events_shared: 0.9597,
    shared_tagged_frames: 77_576,
    same_events_shared_frames: 74_451,
    cohens_kappa: 0.917,
    fleiss_kappa: 0.917,
    gwet_ac1: 0.985,
  },
  spatial_agreement: {
    mean_iou: 0.729,
    // (0.9 + 0.3 + 0.8) / (3 + 31): the 31 lone frames counted as 0.
    mean_iou_all: 0.0588,
    per_frame: { '100': 0.9, '130': 0.3, '160': 0.8 },
    method: 'outline',
    frames_compared: 3,
    frames_one_annotator: 31,
    frames_some_empty: 0,
    one_annotator_ranges: [[170, 200]],
    some_empty_ranges: [],
  },
  // The combined figure, which the panel does not show.
  overall_agreement: 0.499,
};

let answer: AgreementResult = result;
vi.mock('../../api/agreement', () => ({ getAgreement: async () => answer }));

function show() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AgreementPanel sampleId="s1" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  usePlaybackStore.setState({
    currentFrame: 0,
    totalFrames: 77_576,
    rangeStart: 0,
    rangeEnd: null,
    clips: null,
    keyframes: null,
    keptOnly: false,
  });
});

afterEach(() => {
  useScanStore.setState({ isScan: false });
  answer = result;
});

/** The value of a figure ('agreement-shapes' or 'agreement-events'), whose
 *  hover text has the details. */
async function figure(testId: string): Promise<HTMLElement> {
  const box = await screen.findByTestId(testId);
  return box.querySelector<HTMLElement>('[title]')!;
}

describe('AgreementPanel', () => {
  it('names the annotators on one line, their annotations in the hover text', async () => {
    show();
    const ann = await screen.findByText('Ann');
    expect(ann.parentElement!.parentElement).toHaveTextContent('Ann · Bo');
    expect(ann).toHaveAttribute('title', '4 annotations');
    expect(screen.getByText('Agreement')).toBeVisible();
  });

  it('says when only one annotator has annotated', async () => {
    answer = { ...result, annotator_count: 1, annotators: [result.annotators[0]!] };
    show();
    expect(await screen.findByText('One annotator so far.')).toBeVisible();
    expect(screen.getByText('Ann')).toBeVisible();
  });
});

describe('AgreementPanel figures', () => {
  it('gives shapes and events one figure each, never the combined one, with the details in the hover text', async () => {
    answer = video;
    const { container } = show();
    const shapes = await figure('agreement-shapes');
    expect(shapes).toHaveTextContent('73%');
    expect(shapes).toHaveClass('text-amber-600');
    expect(shapes.title).toContain('Mean IoU on 3 frames drawn by both annotators.');
    expect(shapes.title).toContain('Green from 75%, amber from 50%, red below.');

    const events = await figure('agreement-events');
    expect(screen.getByText('Events')).toBeVisible();
    expect(events).toHaveTextContent('96%');
    expect(events).toHaveClass('text-emerald-700');
    expect(events.title).toContain(
      'Same events on 74,451 of the 77,576 frames tagged by both annotators. An annotator with nothing on a frame is not counted on it.',
    );
    expect(events.title).toContain("AC1 0.985 (Almost perfect) · Cohen's κ 0.917: every annotator");

    // Only the figures are written in the panel; the sentences are in the hover text.
    expect(container.textContent).not.toMatch(/Mean IoU|Same events|AC1|annotator only|Green/);
    expect(screen.queryByText(/Overall/)).not.toBeInTheDocument();
    expect(screen.queryByText('50%')).not.toBeInTheDocument();
  });

  it('keeps 100% and 0% for exact values', async () => {
    answer = {
      ...video,
      spatial_agreement: { ...video.spatial_agreement, mean_iou: 0.996 },
      tag_agreement: { ...video.tag_agreement, same_events_shared: 0.004 },
    };
    show();
    expect(await figure('agreement-shapes')).toHaveTextContent('99%');
    expect(await figure('agreement-events')).toHaveTextContent('1%');
  });

  it('counts the frames drawn by one annotator only apart, in the hover text', async () => {
    answer = video;
    show();
    expect((await figure('agreement-shapes')).title).toContain(
      '31 frames drawn by one annotator only, not in the IoU. Counted as 0, the mean IoU is 6%.',
    );
  });

  it('says slice marks and slices on a CT scan, where one differing mark no longer hides the shapes', async () => {
    useScanStore.setState({ isScan: true });
    answer = {
      ...video,
      frame_count: 324,
      tag_agreement: {
        same_events: 0.065,
        tagged_frames: 323,
        same_events_frames: 21,
        same_events_shared: 1,
        shared_tagged_frames: 21,
        same_events_shared_frames: 21,
        cohens_kappa: 0,
        fleiss_kappa: -0.4,
        gwet_ac1: -0.862,
      },
      spatial_agreement: {
        ...video.spatial_agreement,
        mean_iou: 0.93,
        frames_one_annotator: 0,
        one_annotator_ranges: [],
      },
    };
    const { container } = show();
    const shapes = await figure('agreement-shapes');
    expect(shapes).toHaveTextContent('93%');
    expect(shapes).toHaveClass('text-emerald-700');
    expect(shapes.title).toContain('Mean IoU on 3 slices drawn by both annotators.');
    const marks = await figure('agreement-events');
    expect(screen.getByText('Slice marks')).toBeVisible();
    // The figure is on the slices both annotators tagged, as the shapes figure is.
    expect(marks).toHaveTextContent('100%');
    expect(marks).toHaveClass('text-emerald-700');
    expect(marks.title).toContain(
      'Same slice marks on 21 of the 21 slices tagged by both annotators.',
    );
    expect(marks.title).toContain('302 slices tagged by one annotator only, not in it.');
    // Slices are shown from 1: the strip runs over slices 101 to 161.
    expect(screen.getByText('101')).toBeVisible();
    expect(screen.getByText('161')).toBeVisible();
    // Nothing in the panel, its hover text included, speaks of frames or events.
    const titles = [...container.querySelectorAll('[title]')].map((e) => e.getAttribute('title'));
    expect(container.textContent + titles.join(' ')).not.toMatch(/frame|event/i);
  });

  it('with three annotators, counts the frames some of them left empty', async () => {
    answer = {
      ...video,
      annotator_count: 3,
      annotators: [...result.annotators, { id: 'a3', full_name: 'Cy', annotation_count: 2 }],
      spatial_agreement: {
        ...video.spatial_agreement,
        frames_some_empty: 2,
        some_empty_ranges: [
          [100, 100],
          [160, 160],
        ],
      },
    };
    usePlaybackStore.setState({ currentFrame: 100 });
    show();
    const shapes = await figure('agreement-shapes');
    expect(shapes.title).toContain('Mean IoU on 3 frames drawn by two annotators or more.');
    expect(shapes.title).toContain(
      '2 frames where some annotators drew nothing: compared between those who drew.',
    );
    const here = screen.getByTestId('agreement-here');
    expect(here).toHaveTextContent('Frame 100: 90%');
    expect(within(here).getByText(': 90%')).toHaveAttribute(
      'title',
      'Some annotators drew nothing here.',
    );
  });

  it('says when no frame has shapes from two annotators, and still shows the lone ones', async () => {
    answer = {
      ...video,
      spatial_agreement: {
        ...video.spatial_agreement,
        mean_iou: null,
        per_frame: {},
        frames_compared: 0,
      },
    };
    show();
    const shapes = await figure('agreement-shapes');
    expect(shapes).toHaveTextContent('Not compared');
    expect(shapes.title).toContain('No frame has shapes from two annotators yet.');
    expect(shapes.title).toContain('31 frames drawn by one annotator only');
    // The strip shows the stretch of lone frames as grey bars only.
    expect(screen.getByText('170')).toBeVisible();
    expect(screen.getByText('200')).toBeVisible();
    const bars = screen.getAllByRole('button', { name: /Go to frame/ });
    expect(bars).toHaveLength(31);
    expect(bars.every((b) => b.title.endsWith('drawn by one annotator only, not in the IoU'))).toBe(
      true,
    );
  });

  it('says when no frame was tagged by both annotators', async () => {
    answer = {
      ...video,
      tag_agreement: {
        ...video.tag_agreement,
        same_events: 0,
        tagged_frames: 40,
        same_events_frames: 0,
        same_events_shared: null,
        shared_tagged_frames: 0,
        same_events_shared_frames: null,
      },
    };
    show();
    const events = await figure('agreement-events');
    expect(events).toHaveTextContent('Not compared');
    expect(events.title).toContain('No frame was tagged by both annotators yet.');
    expect(events.title).toContain('40 frames tagged by one annotator only, not in it.');
  });

  it('shows an events-only sample without a shapes figure', async () => {
    answer = {
      ...video,
      spatial_agreement: {
        ...result.spatial_agreement,
        mean_iou: null,
        frames_compared: 0,
      },
    };
    show();
    expect(await screen.findByText('Events')).toBeVisible();
    expect(screen.queryByText('Shapes')).not.toBeInTheDocument();
  });

  it('says why a figure is missing when it was not computed', async () => {
    answer = {
      ...video,
      tag_agreement: {
        same_events: null,
        tagged_frames: null,
        same_events_frames: null,
        same_events_shared: null,
        shared_tagged_frames: null,
        same_events_shared_frames: null,
        cohens_kappa: null,
        fleiss_kappa: null,
        gwet_ac1: null,
        not_computed: 'too many tags to compare',
      },
      spatial_agreement: {
        ...video.spatial_agreement,
        mean_iou: null,
        per_frame: {},
        not_computed: 'too many or too complex shapes to compare',
      },
    };
    show();
    const events = await figure('agreement-events');
    expect(events).toHaveTextContent('Not computed');
    expect(events.title).toBe('Not computed: too many tags to compare.');
    const shapes = await figure('agreement-shapes');
    expect(shapes).toHaveTextContent('Not computed');
    expect(shapes.title).toContain('Not computed: too many or too complex shapes to compare.');
    // Without the scores the strip would show only the lone frames.
    expect(screen.queryByTestId('agreement-strip')).not.toBeInTheDocument();
  });

  it('says nothing is compared yet when there are neither shapes nor events', async () => {
    answer = {
      ...result,
      spatial_agreement: { ...result.spatial_agreement, mean_iou: null, frames_compared: 0 },
    };
    show();
    expect(await screen.findByText('Nothing to compare yet.')).toBeVisible();
  });

  it('marks an approximate shape figure', async () => {
    answer = { ...video, spatial_agreement: { ...video.spatial_agreement, method: 'box' } };
    show();
    const shapes = await figure('agreement-shapes');
    expect(shapes).toHaveTextContent('≈ 73%');
    expect(shapes.title).toContain('Approximate: compared by the boxes around the shapes.');
  });
});

describe('AgreementPanel strip', () => {
  it('spans the stretch with shapes, not the whole video', async () => {
    answer = video;
    show();
    expect(await screen.findByTestId('agreement-strip')).toBeVisible();
    expect(screen.getByText('100')).toBeVisible();
    expect(screen.getByText('200')).toBeVisible();
    expect(screen.queryByText('77,575')).not.toBeInTheDocument();
    // 101 frames, one bar each.
    expect(screen.getAllByRole('button', { name: /Go to frame/ })).toHaveLength(101);
  });

  it('draws frames drawn by one annotator only as their own grey bars, with a tooltip', async () => {
    answer = video;
    show();
    const lone = await screen.findByRole('button', { name: 'Go to frame 180' });
    expect(lone.title).toBe('Frames 180–180: 1 frame drawn by one annotator only, not in the IoU');
    expect(lone.querySelector('span')).toHaveClass('bg-gray-300');
    const compared = screen.getByRole('button', { name: 'Go to frame 130' });
    expect(compared.title).toBe('Frames 130–130: lowest IoU 30% (1 frame compared)');
    expect(compared.querySelector('span')).toHaveClass('bg-red-500');
    // A frame with no shapes between them is an empty bar.
    const empty = screen.getByRole('button', { name: 'Go to frame 165' });
    expect(empty.title).toBe('Frames 165–165: nothing to compare');
    expect(empty.querySelector('span')).toBeNull();
  });

  it('goes to the start of a bar on a click, and gives its score under the strip', async () => {
    answer = video;
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Go to frame 130' }));
    expect(usePlaybackStore.getState().currentFrame).toBe(130);
    expect(screen.getByTestId('agreement-here')).toHaveTextContent('Frame 130: 30%');
    expect(screen.getByText(': 30%')).toHaveClass('text-red-600');
  });

  it('shows the playhead only while it is inside the stretch', async () => {
    answer = video;
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    await screen.findByTestId('agreement-strip');
    expect(screen.queryByTestId('agreement-playhead')).not.toBeInTheDocument();
    act(() => usePlaybackStore.setState({ currentFrame: 150 }));
    const playhead = screen.getByTestId('agreement-playhead');
    // Frame 150 is the 51st of the 101 frames of the stretch.
    expect(parseFloat(playhead.style.left)).toBeCloseTo((50.5 / 101) * 100, 3);
    act(() => usePlaybackStore.setState({ currentFrame: 201 }));
    expect(screen.queryByTestId('agreement-playhead')).not.toBeInTheDocument();
  });

  it('says on a lone frame that one annotator drew it, and only the frame elsewhere', async () => {
    answer = video;
    usePlaybackStore.setState({ currentFrame: 175 });
    show();
    const here = await screen.findByTestId('agreement-here');
    expect(here).toHaveTextContent('Frame 175: one annotator');
    act(() => usePlaybackStore.setState({ currentFrame: 165 }));
    expect(here).toHaveTextContent(/^Frame 165$/);
  });

  it('works the same on a sample made of clips', async () => {
    usePlaybackStore.setState({
      clips: [
        [90, 139],
        [150, 209],
      ],
      currentFrame: 95,
    });
    answer = video;
    show();
    await screen.findByTestId('agreement-strip');
    // From frame 100 (cell 10) to frame 200 (cell 100): 91 bars, none for the gap.
    const bars = screen.getAllByRole('button', { name: /Go to frame/ });
    expect(bars).toHaveLength(91);
    expect(screen.queryByRole('button', { name: 'Go to frame 145' })).not.toBeInTheDocument();
    expect(screen.getByText('100')).toBeVisible();
    expect(screen.getByText('200')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Go to frame 180' }).title).toMatch(
      /drawn by one annotator only/,
    );
    // Frame 95 is before the stretch: no playhead.
    expect(screen.queryByTestId('agreement-playhead')).not.toBeInTheDocument();
    act(() => usePlaybackStore.setState({ currentFrame: 160 }));
    const playhead = screen.getByTestId('agreement-playhead');
    // Frame 160 is cell 60, the 51st cell of the 91 from 10 to 100.
    expect(parseFloat(playhead.style.left)).toBeCloseTo((50.5 / 91) * 100, 3);
  });
});

// The AC1 detail names events and frames on a video, slice marks and slices
// on a CT scan.
describe("AgreementPanel's AC1 detail", () => {
  const withTags: AgreementResult = {
    ...result,
    tag_agreement: {
      same_events: 0.8,
      tagged_frames: 10,
      same_events_frames: 8,
      same_events_shared: 0.8,
      shared_tagged_frames: 10,
      same_events_shared_frames: 8,
      cohens_kappa: 0.5,
      fleiss_kappa: null,
      gwet_ac1: 0.7,
    },
  };

  it('speaks of events over frames on a video', async () => {
    answer = withTags;
    show();
    const events = await figure('agreement-events');
    expect(events.title).toContain(
      "AC1 0.700 (Substantial) · Cohen's κ 0.500: every annotator, on every tagged frame and every event, corrected for chance. 1 = all agree everywhere, 0 = no better than chance.",
    );
  });

  it('of slice marks over slices on a CT scan', async () => {
    useScanStore.setState({ isScan: true });
    answer = withTags;
    show();
    const events = await figure('agreement-events');
    expect(events.title).toMatch(
      /on every tagged slice and every slice mark, corrected for chance\./,
    );
    expect(events.title).not.toMatch(/event|frame/);
  });
});
