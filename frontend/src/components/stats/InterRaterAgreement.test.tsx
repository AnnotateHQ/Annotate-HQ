import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import InterRaterAgreement from './InterRaterAgreement';
import type { AgreementResult } from '@/api/agreement';
import type { Dataset, Sample } from '@/types';

function figures(over: {
  iou?: number | null;
  alone?: number;
  same?: number | null;
  ac1?: number | null;
  overall?: number | null;
  method?: 'outline' | 'box';
  iouAll?: number | null;
  shared?: number | null;
  sharedFrames?: number | null;
}): AgreementResult {
  return {
    annotator_count: 2,
    annotators: [],
    frame_count: 100,
    tag_agreement: {
      same_events: over.same ?? null,
      tagged_frames: over.same == null ? 0 : 100,
      same_events_frames: over.same == null ? 0 : Math.round(over.same * 100),
      same_events_shared: over.shared ?? null,
      shared_tagged_frames: over.sharedFrames ?? (over.shared == null ? 0 : 50),
      same_events_shared_frames: over.shared == null ? null : Math.round(over.shared * 50),
      cohens_kappa: null,
      fleiss_kappa: null,
      gwet_ac1: over.ac1 ?? null,
    },
    spatial_agreement: {
      mean_iou: over.iou ?? null,
      mean_iou_all: over.iouAll ?? null,
      per_frame: {},
      method: over.method ?? 'outline',
      frames_compared: over.iou == null ? 0 : 10,
      frames_one_annotator: over.alone ?? 0,
      frames_some_empty: 0,
      one_annotator_ranges: [],
      some_empty_ranges: [],
    },
    per_frame_agreement: {},
    overall_agreement: over.overall ?? null,
  };
}

const dataset = (id: string, kind: 'video' | 'ct') =>
  ({ id, name: `DS ${id}`, media_kind: kind }) as Dataset;
const sample = (id: string, datasetId: string) =>
  ({ id, name: `Sample ${id}`, dataset_id: datasetId }) as Sample;

function show(
  data: Record<string, AgreementResult>,
  samples: Sample[],
  datasets: Dataset[] = [dataset('dv', 'video')],
  hiddenCount = 0,
) {
  return render(
    <MemoryRouter>
      <InterRaterAgreement
        agreementData={data}
        samples={samples}
        datasetMap={new Map(datasets.map((d) => [d.id, d]))}
        hiddenCount={hiddenCount}
      />
    </MemoryRouter>,
  );
}

/** A summary card's two figures with what each is, as read on screen. */
const card = (testId: string) => screen.getByTestId(testId).textContent;

describe('InterRaterAgreement', () => {
  it('gives shapes and events one card each, every figure saying what it is, never the combined one', () => {
    show(
      {
        s1: figures({ iou: 0.9, iouAll: 0.9, same: 0.95, shared: 0.95, ac1: 0.98, overall: 0.4 }),
        s2: figures({ iou: 0.7, iouAll: 0.6, same: 0.85, shared: 0.85, ac1: 0.9, overall: 0.4 }),
      },
      [sample('s1', 'dv'), sample('s2', 'dv')],
    );
    expect(
      screen.getByText('Shapes: overlap (IoU)', { selector: '.stat-card-label' }),
    ).toBeVisible();
    expect(card('irr-shapes')).toBe('80.0%where 2+ annotators drew75.0%all frames with shapes');
    // How each figure is counted is in its hover text.
    expect(
      within(screen.getByTestId('irr-shapes')).getByTitle(
        'Frames drawn by two annotators or more: how much their shapes overlap. A frame drawn by one annotator alone is left out.',
      ),
    ).toHaveTextContent('80.0%');
    expect(
      within(screen.getByTestId('irr-shapes')).getByTitle(
        'Every frame with shapes: a frame drawn by one annotator alone counts 0.',
      ),
    ).toHaveTextContent('75.0%');
    expect(within(screen.getByTestId('irr-shapes')).getByText('80.0%')).toHaveClass(
      'text-emerald-600',
    );
    // What IoU is, in one line.
    expect(
      screen.getByText("IoU: how much the annotators' shapes overlap. 100% = the same shapes."),
    ).toBeVisible();

    expect(screen.getByText('Events: same events', { selector: '.stat-card-label' })).toBeVisible();
    // One events figure on the frames 2+ annotators tagged, and AC1 for every annotator; no
    // figure that an annotator with no events at all would bring to 0%.
    expect(card('irr-events')).toBe('90.0%where 2+ annotators tagged0.94AC1, every annotator');
    expect(
      within(screen.getByTestId('irr-events')).getByTitle(
        'Frames tagged by two annotators or more: the share on which they all chose the same events. An annotator with nothing on a frame is not counted on it.',
      ),
    ).toHaveTextContent('90.0%');
    expect(
      within(screen.getByTestId('irr-events')).getByTitle(
        'Every annotator, on every tagged frame and every event, corrected for chance. 1 = all agree everywhere, 0 = no better than chance, below 0 = worse than chance.',
      ),
    ).toHaveTextContent('0.94');
    expect(screen.getByText('AC1: 1 = all annotators agree everywhere, 0 = chance.')).toBeVisible();
    expect(screen.queryByText(/all tagged/i)).not.toBeInTheDocument();

    expect(screen.queryByText(/Overall/i)).not.toBeInTheDocument();
    expect(screen.queryByText('40.0%')).not.toBeInTheDocument();
  });

  it("gives each sample's figures a column of their own, each named, coloured apart", () => {
    show(
      {
        s1: figures({
          iou: 0.93,
          iouAll: 0.6,
          alone: 2,
          same: 0.065,
          shared: 0.8,
          ac1: -0.862,
          overall: 0.499,
        }),
      },
      [sample('s1', 'dv')],
    );
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).toEqual([
      'Sample',
      'Dataset',
      'Annotators',
      'Shapes: overlap (IoU)',
      'Events: same events',
      'AC1',
      '2+ annotators',
      'All frames',
      '2+ annotators',
    ]);
    const row = screen.getByRole('row', { name: /Sample s1/ });
    const cells = within(row)
      .getAllByRole('cell')
      .map((c) => c.textContent);
    expect(cells).toEqual(['Sample s1', 'DS dv', '2', '93.0%', '60.0%', '80.0%', '-0.86']);
    expect(within(row).getByText('93.0%')).toHaveClass('text-emerald-600');
    expect(within(row).getByText('60.0%')).toHaveClass('text-yellow-600');
    expect(within(row).queryByText('49.9%')).not.toBeInTheDocument();
  });

  it('averages both figures over the same samples: those more than one annotator did', () => {
    show(
      {
        s1: figures({ iou: 0.9, alone: 12, iouAll: 0.6, same: 0.4, shared: 0.8 }),
        s2: figures({ iou: 0.7, alone: 3, iouAll: 0.4, same: 0.2, shared: 0.6 }),
        // Only one annotator has worked on it so far: counted as 0 in the second
        // figures, it would pull them down for a sample nobody compared yet.
        s3: figures({ alone: 16, iouAll: 0, same: 0, sharedFrames: 0 }),
      },
      [sample('s1', 'dv'), sample('s2', 'dv'), sample('s3', 'dv')],
    );
    expect(card('irr-shapes')).toMatch(/^80\.0%.*50\.0%/);
    expect(card('irr-events')).toMatch(/^70\.0%/);
    const cells = (id: string) =>
      within(screen.getByRole('row', { name: new RegExp(`Sample ${id}`) }))
        .getAllByRole('cell')
        .slice(3, 6);
    expect(cells('s1').map((c) => c.textContent)).toEqual(['90.0%', '60.0%', '80.0%']);
    // The sample's own row still shows what can be computed for it, and why
    // the rest is not there.
    const s3 = cells('s3');
    expect(s3.map((c) => c.textContent)).toEqual(['–', '0.0%', '–']);
    expect(within(s3[0]!).getByText('–')).toHaveAttribute(
      'title',
      'No frame has shapes from two annotators or more.',
    );
    expect(within(s3[2]!).getByText('–')).toHaveAttribute(
      'title',
      'No frame was tagged by two annotators or more.',
    );
  });

  it('gives no card figure, and says why, when nothing was compared', () => {
    show({ s1: figures({ alone: 16, iouAll: 0, same: 0, sharedFrames: 0, ac1: 0.188 }) }, [
      sample('s1', 'dv'),
    ]);
    const shapes = within(screen.getByTestId('irr-shapes')).getAllByText('–');
    expect(shapes).toHaveLength(2);
    expect(shapes[0]).toHaveAttribute(
      'title',
      'No sample has a frame with shapes from two annotators or more.',
    );
    expect(within(screen.getByTestId('irr-events')).getAllByText('–')[0]).toHaveAttribute(
      'title',
      'No sample has a frame tagged by two annotators or more.',
    );
    expect(screen.getByTestId('irr-ac1')).toHaveTextContent('0.19');
  });

  it('says slice marks and slices for CT scans', () => {
    show(
      { s1: figures({ iou: 0.93, alone: 1, same: 0.5, shared: 0.5 }) },
      [sample('s1', 'dc')],
      [dataset('dc', 'ct')],
    );
    expect(
      screen.getByText('Slice marks: same slice marks', { selector: '.stat-card-label' }),
    ).toBeVisible();
    expect(card('irr-events')).toBe('50.0%where 2+ annotators tagged–AC1, every annotator');
    expect(
      within(screen.getByTestId('irr-events')).getByTitle(
        /^Slices tagged by two annotators or more: the share on which they all chose the same slice marks\./,
      ),
    ).toBeVisible();
    expect(card('irr-shapes')).toMatch(/where 2\+ annotators drew.*all slices with shapes$/);
    expect(
      screen.getByRole('columnheader', { name: 'Slice marks: same slice marks' }),
    ).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'All slices' })).toBeVisible();
  });

  it('names both when videos and CT scans are mixed', () => {
    show(
      { s1: figures({ same: 0.5, shared: 0.5 }), s2: figures({ same: 0.7, shared: 0.7 }) },
      [sample('s1', 'dv'), sample('s2', 'dc')],
      [dataset('dv', 'video'), dataset('dc', 'ct')],
    );
    expect(
      screen.getByText('Events and slice marks: same events or slice marks', {
        selector: '.stat-card-label',
      }),
    ).toBeVisible();
    expect(
      within(screen.getByTestId('irr-events')).getByTitle(
        /^Frames or slices tagged by two annotators or more/,
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId('irr-events')).getByTitle(/every event or slice mark/),
    ).toBeVisible();
  });

  it('marks an average that includes shapes compared by their boxes', () => {
    show({ s1: figures({ iou: 0.8, method: 'box' }) }, [sample('s1', 'dv')]);
    expect(within(screen.getByTestId('irr-shapes')).getAllByText('≈ 80.0%')).toHaveLength(2);
    expect(screen.getByTestId('irr-shapes').title).toMatch(/^Approximate/);
  });

  it('shows nothing without samples that two annotators rated', () => {
    const { container } = show({ s1: { ...figures({}), annotator_count: 1 } }, [
      sample('s1', 'dv'),
    ]);
    expect(container).toBeEmptyDOMElement();
  });

  it('says on how many samples agreement is hidden because the person annotates them', () => {
    show({}, [], undefined, 1);
    expect(screen.getByText('Inter-Rater Agreement')).toBeVisible();
    expect(screen.getByTestId('agreement-hidden')).toHaveTextContent(
      'Agreement is hidden on 1 sample you annotate.',
    );
  });

  it('says it under the figures of the samples shown', () => {
    show({ s1: figures({ iou: 0.8 }) }, [sample('s1', 'dv')], undefined, 3);
    expect(screen.getByText('Sample s1')).toBeVisible();
    expect(screen.getByTestId('agreement-hidden')).toHaveTextContent(
      'Agreement is hidden on 3 samples you annotate.',
    );
  });
});
