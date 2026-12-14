import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import SampleModal from './SampleModal';
import type { Dataset, Sample } from '../../types';

const dataset = { id: 'd1', frame_count: 2000, fps: 30, width: 1280, height: 720 } as Dataset;

function show(sample: Partial<Sample>, of: Dataset = dataset) {
  render(
    <SampleModal
      sample={{ id: 's1', name: 'S', status: 'pending', created_at: '', ...sample } as Sample}
      dataset={of}
      isAnnotator={false}
      isReviewer={false}
      statusPending={false}
      onTransition={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

const frames = () => screen.getByText('Frames').parentElement!.textContent;

describe('SampleModal', () => {
  it("counts a sample of clips by its clips' frames, and lists them", () => {
    show({
      sample_type: 'clips',
      start_frame: 700,
      end_frame: 1999,
      keyframes: {
        clips: [
          [700, 1299],
          [1420, 1999],
        ],
      },
    });
    expect(frames()).toContain('1,180');
    expect(screen.getByText('2 clips:')).toBeInTheDocument();
    expect(screen.getByText('700 – 1299, 1420 – 1999')).toBeInTheDocument();
  });

  it('counts a stretch of the video by its own frames', () => {
    show({ sample_type: 'frame_range', start_frame: 0, end_frame: 599, keyframes: null });
    expect(frames()).toContain('600');
  });

  // A sample at 1 frame a second of a 30 fps video covers the video from its
  // first frame to its last, at the rate it keeps.
  it('gives a reduced-rate sample the time it covers and the rate it keeps', () => {
    show({
      sample_type: 'reduced_fps',
      start_frame: 0,
      keyframes: { mode: 'stride', fps: 1, stride: 30, frames: [0, 30, 60, 90, 1770] },
    });
    expect(frames()).toContain('5');
    expect(screen.getByText('Duration').parentElement!.textContent).toContain('0:59');
    expect(screen.getByText('FPS').parentElement!.textContent).toContain('1 (video: 30)');
  });

  // Clips of a 1 fps sample stay at 1 fps: the frames it kept in its clips, the
  // time of its clips, and its clips listed.
  it('gives a sample of clips at a reduced rate its kept frames, its clips and their time', () => {
    show({
      sample_type: 'reduced_fps',
      start_frame: 60,
      end_frame: 299,
      keyframes: {
        mode: 'stride',
        fps: 1,
        stride: 30,
        frames: [60, 90, 270],
        clips: [
          [60, 119],
          [270, 299],
        ],
      },
    });
    expect(frames()).toContain('3');
    expect(screen.getByText('2 clips:')).toBeInTheDocument();
    expect(screen.getByText('60 – 119, 270 – 299')).toBeInTheDocument();
    // 90 frames at 30 fps.
    expect(screen.getByText('Duration').parentElement!.textContent).toContain('0:03');
    expect(screen.getByText('FPS').parentElement!.textContent).toContain('1 (video: 30)');
  });

  it('counts a sample of separate frames by its frames', () => {
    show({ sample_type: 'keyframes', start_frame: 0, keyframes: { frames: [0, 50, 100] } });
    expect(frames()).toContain('3');
  });

  // The time spent uses the same format as the sample lists (for example "9s").
  // The panel said "Status: Review" where every other page says "In Review".
  it('names the status as the rest of the app does', () => {
    show({ status: 'review' });
    expect(screen.getByText('Status:').textContent).toBe('Status: In Review');
    show({ status: 'in_progress' });
    expect(screen.getAllByText('Status:')[1]!.textContent).toBe('Status: In Progress');
  });

  it('writes the time spent as the lists do', () => {
    show({ sample_type: 'frame_range', start_frame: 0, end_frame: 99, time_spent_seconds: 9 });
    expect(screen.getByText('9s')).toBeInTheDocument();
    expect(screen.queryByText('0m 9s')).toBeNull();
  });
});

/** A CT scan has slices, counted from 1, and no frame rate. */
describe('the range of a sample taken at a lower rate', () => {
  it('is Full video when it runs over the whole video', () => {
    show({
      sample_type: 'reduced_fps',
      start_frame: 0,
      end_frame: null,
      keyframes: { mode: 'fps', fps: 1, frames: [0, 30, 60] },
    });
    expect(screen.getByText('Frame range:').nextSibling).toHaveTextContent('Full video');
  });
});

describe('SampleModal of a CT scan', () => {
  const scan = {
    id: 'd2',
    frame_count: 120,
    fps: 1,
    width: 512,
    height: 512,
    media_kind: 'ct',
  } as Dataset;

  it('counts slices, numbered from 1, with no duration or fps', () => {
    show({ sample_type: 'frame_range', start_frame: 0, end_frame: 59, keyframes: null }, scan);
    expect(screen.getByText('Slices').parentElement!.textContent).toContain('60');
    expect(screen.getByText('Slice range')).toBeInTheDocument();
    expect(screen.getByText('Slice range:')).toBeInTheDocument();
    expect(screen.getByText(/1 –\s*60/)).toBeInTheDocument();
    expect(screen.queryByText('FPS')).not.toBeInTheDocument();
    expect(screen.queryByText('Duration')).not.toBeInTheDocument();
    expect(screen.queryByText('Frames')).not.toBeInTheDocument();
  });

  it('names a sample of the whole scan "Whole scan"', () => {
    show({ sample_type: 'full_video', start_frame: 0, keyframes: null }, scan);
    expect(screen.getByText('Whole scan')).toBeInTheDocument();
  });

  it('lists slice ranges from 1', () => {
    show(
      {
        sample_type: 'clips',
        start_frame: 0,
        keyframes: {
          clips: [
            [0, 9],
            [20, 29],
          ],
        },
      },
      scan,
    );
    expect(screen.getByText('2 slice ranges:')).toBeInTheDocument();
    expect(screen.getByText('1 – 10, 21 – 30')).toBeInTheDocument();
  });
});
