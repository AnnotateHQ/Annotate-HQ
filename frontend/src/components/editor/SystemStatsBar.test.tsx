import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import SystemStatsBar from './SystemStatsBar';
import { useEditorUIStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import type { DetectionRun } from '../../api/detection';
import type { SegmentRun } from '../../api/segment';
import type { TrackingRun } from '../../api/tracking';

const getSystemStats = vi.fn();
vi.mock('../../api/ai', () => ({ getSystemStats: () => getSystemStats() }));

/**
 * Who this bar is for.
 *
 * Every figure it can show, except the device and the ready/busy status, is
 * machine-wide. Shown to an annotator, such figures read as their own: with
 * two propagations running, both windows would show "1 queued" (meaning "one
 * behind me" in one and "me" in the other) and the same percentage, so a
 * colleague's job finishing would look like their own restarting from zero.
 * Annotators therefore see machine-wide figures only as ready or busy, and
 * their own jobs separately, tracked by id.
 */
const STATS = {
  device: 'cpu',
  ram: { used_gb: 1.6, total_gb: 15.4, percent: 10.3, free_gb: 13.8, headroom_ok: true },
  predictor_pool: {
    active_sessions: 2,
    active_video_sessions: 2,
    session_ttl_seconds: 120,
    idle_seconds: 0,
  },
  propagation: { active: false, progress: 0, queued: 0 },
};
/** A Track run or a Propagate running on the AI service, and one waiting. */
const QUEUE_BUSY = { active: true, progress: 40, queued: 1 };

describe('SystemStatsBar', () => {
  beforeEach(() => {
    getSystemStats.mockResolvedValue(STATS);
    useAuthStore.setState({ status: 'authenticated' });
    useEditorUIStore.getState().setMyPropagation(null);
    useEditorUIStore.getState().setMyAiSegment(null);
  });
  afterEach(() => {
    vi.clearAllMocks();
    useEditorUIStore.getState().setMyPropagation(null);
    useEditorUIStore.getState().setMyAiSegment(null);
  });

  it('asks nothing while nobody is signed in (a session that ended)', async () => {
    vi.useFakeTimers();
    try {
      useAuthStore.setState({ status: 'anonymous' });
      render(<SystemStatsBar />);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(getSystemStats).not.toHaveBeenCalled();
      useAuthStore.setState({ status: 'authenticated' });
      await vi.advanceTimersByTimeAsync(6000);
      expect(getSystemStats).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells an annotator only what they can act on', async () => {
    render(<SystemStatsBar />);
    // The device, and whether their next click will be accepted.
    expect(await screen.findByText('CPU')).toBeInTheDocument();
    expect(screen.getByText('AI ready')).toBeInTheDocument();
    // ...and none of the machine-wide figures that read as personal.
    expect(screen.queryByText(/image/)).not.toBeInTheDocument();
    expect(screen.queryByText(/propagat/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/queued|waiting/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/frees in/)).not.toBeInTheDocument();
  });

  it('says what CPU means, after a warning sign, and nothing of the kind on a GPU', async () => {
    const view = render(<SystemStatsBar />);
    const cpu = await screen.findByText('CPU');
    expect(screen.getByText('No graphics card: the AI tools are slower.')).toBeInTheDocument();
    expect(cpu.parentElement!.querySelector('svg.lucide-triangle-alert')).not.toBeNull();
    view.unmount();

    getSystemStats.mockResolvedValue({ ...STATS, device: 'cuda' });
    render(<SystemStatsBar />);
    const gpu = await screen.findByText('GPU');
    expect(screen.queryByText(/No graphics card/)).not.toBeInTheDocument();
    expect(gpu.parentElement!.querySelector('svg.lucide-triangle-alert')).toBeNull();
  });

  // The bar says only whether the user's own work waits, why and for how many: what the GPU
  // does for others is not counted (a Track run of one's own read as someone else's).
  it('names the device and counts nothing of what others do', async () => {
    getSystemStats.mockResolvedValue({
      ...STATS,
      device: 'cuda',
      vram: { used_gb: 2, total_gb: 16, percent: 12, headroom_ok: true },
      gpu_use: { tracking: 1, detection: 1, training: 0, people: 2 },
    });
    render(<SystemStatsBar />);
    expect(await screen.findByText('GPU')).toBeInTheDocument();
    expect(screen.queryByText(/tracking run|people using|free/)).not.toBeInTheDocument();
    // No one else's progress.
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it('says the service is busy when it will not take more work', async () => {
    // The one system-wide fact worth surfacing: it changes what to expect from
    // the next click, and the request will wait rather than fail.
    getSystemStats.mockResolvedValue({
      ...STATS,
      ram: { ...STATS.ram, headroom_ok: false },
    });
    render(<SystemStatsBar />);
    expect(await screen.findByText('AI busy')).toBeInTheDocument();
  });

  it('reads VRAM headroom, not RAM, on a GPU machine', async () => {
    getSystemStats.mockResolvedValue({
      ...STATS,
      device: 'cuda',
      ram: { ...STATS.ram, headroom_ok: true },
      vram: { used_gb: 2, total_gb: 16, percent: 12, headroom_ok: false },
    });
    render(<SystemStatsBar />);
    // On a GPU machine VRAM is the limit, so free RAM must not show "AI ready"
    // while GPU memory is full.
    expect(await screen.findByText('AI busy')).toBeInTheDocument();
  });

  // A Propagate started now would wait behind these runs, so the bar must not
  // show "AI ready".
  it('does not say "AI ready" while the AI works through Track runs or Propagates', async () => {
    getSystemStats.mockResolvedValue({ ...STATS, propagation: QUEUE_BUSY });
    render(<SystemStatsBar />);
    const busy = await screen.findByText('AI busy');
    expect(busy.getAttribute('title')).toMatch(/Track run or a Propagate/);
    expect(screen.queryByText('AI ready')).not.toBeInTheDocument();
  });

  // The machine's sessions and its propagation were read as other people's work, although
  // they included the superuser's own Track run.
  it("gives a superuser the machine's memory, and no count of sessions or propagations", async () => {
    getSystemStats.mockResolvedValue({ ...STATS, propagation: QUEUE_BUSY });
    render(<SystemStatsBar detailed />);
    expect(await screen.findByText(/RAM 1.6\/15.4GB/)).toBeInTheDocument();
    expect(screen.queryByText(/image|propagation|Machine|waiting/)).not.toBeInTheDocument();
  });

  it('leaves out the free GPU memory when the GPU did not answer', async () => {
    getSystemStats.mockResolvedValue({
      ...STATS,
      device: 'cuda',
      vram: { used_gb: 2, total_gb: 16, percent: 12, free_gb: null, headroom_ok: true },
    });
    render(<SystemStatsBar detailed />);
    expect(await screen.findByText(/VRAM 2\/16GB/)).toBeInTheDocument();
    expect(screen.queryByText(/GB free/)).not.toBeInTheDocument();
  });

  it('renders nothing at all until the first poll answers', () => {
    getSystemStats.mockResolvedValue(null);
    const { container } = render(<SystemStatsBar />);
    expect(container).toBeEmptyDOMElement();
  });

  it('survives a service that reports no memory figures', async () => {
    // When psutil is missing or the service is older, the bar still names the
    // device, and shows no ready/busy status it cannot back up.
    getSystemStats.mockResolvedValue({ device: 'cpu', ram: { error: 'psutil not available' } });
    render(<SystemStatsBar />);
    expect(await screen.findByText('CPU')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/AI ready|AI busy/)).not.toBeInTheDocument();
    });
  });
  // ── The user's own jobs ──

  it('shows your queue position, in amber, while you wait', async () => {
    useEditorUIStore.getState().setMyPropagation({ status: 'queued', progress: 0, ahead: 2 });
    render(<SystemStatsBar />);
    const el = await screen.findByText(/2 ahead of you/);
    expect(el).toBeInTheDocument();
    expect(el.className).toMatch(/amber/);
    // The user's own job replaces the general ready/busy status, so that the
    // two do not compete.
    expect(screen.queryByText('AI ready')).not.toBeInTheDocument();
  });

  it('turns green once your own propagation is the one running', async () => {
    useEditorUIStore.getState().setMyPropagation({ status: 'running', progress: 40, ahead: 0 });
    render(<SystemStatsBar />);
    const el = await screen.findByText(/Your propagation 40%/);
    expect(el.className).toMatch(/green/);
  });

  it('shows the time left of your propagation once it is estimated', async () => {
    useEditorUIStore
      .getState()
      .setMyPropagation({ status: 'running', progress: 40, ahead: 0, left: 75 });
    render(<SystemStatsBar />);
    expect(
      await screen.findByText('Your propagation 40%, about 1 minute left'),
    ).toBeInTheDocument();
  });

  it('shows your wait before the first machine poll has answered', async () => {
    // The queue position must not wait for the unrelated stats request.
    getSystemStats.mockResolvedValue(null);
    useEditorUIStore.getState().setMyPropagation({ status: 'queued', progress: 0, ahead: 1 });
    render(<SystemStatsBar />);
    expect(await screen.findByText(/1 ahead of you/)).toBeInTheDocument();
  });

  // While Propagate captures its frames and starts its session ("Initializing
  // SAM2 session…"), the bar shows that the user's propagation is starting.
  it('does not say "AI ready" while your propagation is starting', async () => {
    useEditorUIStore.getState().setPropagationRunning(true);
    try {
      render(<SystemStatsBar />);
      expect(await screen.findByText('CPU')).toBeInTheDocument();
      expect(screen.getByText('Your propagation: starting')).toBeInTheDocument();
      expect(screen.queryByText('AI ready')).not.toBeInTheDocument();
    } finally {
      useEditorUIStore.getState().setPropagationRunning(false);
    }
  });

  it('goes back to the ready/busy status when your job ends', async () => {
    useEditorUIStore.getState().setMyPropagation({ status: 'running', progress: 90, ahead: 0 });
    const { rerender } = render(<SystemStatsBar />);
    expect(await screen.findByText(/Your propagation 90%/)).toBeInTheDocument();
    useEditorUIStore.getState().setMyPropagation(null);
    rerender(<SystemStatsBar />);
    await waitFor(() => {
      expect(screen.queryByText(/Your propagation/)).not.toBeInTheDocument();
    });
    expect(screen.getByText('AI ready')).toBeInTheDocument();
  });

  // ── AI Segment (click-to-segment) ──

  it('reports your segmentation in the bar, not over the frame', async () => {
    useEditorUIStore.getState().setMyAiSegment({ state: 'computing' });
    render(<SystemStatsBar />);
    expect(await screen.findByText('Segmenting…')).toBeInTheDocument();
  });

  it('shows a superuser how the last one went, without naming the device twice', async () => {
    useEditorUIStore.getState().setMyAiSegment({
      state: 'done',
      device: 'cpu',
      ms: 84.3,
      cached: true,
      score: 0.972,
      points: 2,
    });
    render(<SystemStatsBar detailed />);
    expect(await screen.findByText('84 ms cached · 97% · 2 points')).toBeInTheDocument();
    expect(screen.getAllByText(/CPU/)).toHaveLength(1);
  });

  it('shows an annotator no figures of the last one: the shape on the canvas shows it', async () => {
    useEditorUIStore.getState().setMyAiSegment({
      state: 'done',
      device: 'cpu',
      ms: 117.3,
      cached: true,
      score: 0.95,
      points: 2,
    });
    const { container } = render(<SystemStatsBar />);
    expect(await screen.findByText('AI ready')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/ms|pt|point|%/);
    expect(screen.getAllByText(/CPU/)).toHaveLength(1);
  });

  // "AI ready" next to "Starting AI…" or "Segmenting…" would contradict the
  // status of the user's own click.
  it.each([
    ['warming', 'Starting AI…'],
    ['computing', 'Segmenting…'],
  ] as const)('does not say "AI ready" while your click is %s', async (state, shown) => {
    useEditorUIStore.getState().setMyAiSegment({ state });
    render(<SystemStatsBar />);
    expect(await screen.findByText('CPU')).toBeInTheDocument();
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.queryByText('AI ready')).not.toBeInTheDocument();
  });

  it('shows a segmentation even before the machine poll answers', async () => {
    getSystemStats.mockResolvedValue(null);
    useEditorUIStore.getState().setMyAiSegment({ state: 'warming' });
    render(<SystemStatsBar />);
    expect(await screen.findByText('Starting AI…')).toBeInTheDocument();
  });

  it('shows a propagation and a segmentation side by side', async () => {
    // They are two different operations by the same person; one must not
    // silently replace the other.
    useEditorUIStore.getState().setMyPropagation({ status: 'running', progress: 55, ahead: 0 });
    useEditorUIStore.getState().setMyAiSegment({ state: 'computing' });
    render(<SystemStatsBar />);
    expect(await screen.findByText(/Your propagation 55%/)).toBeInTheDocument();
    expect(screen.getByText('Segmenting…')).toBeInTheDocument();
  });
});

// A Track run shows in the bar next to the device, as a propagation does.
describe('SystemStatsBar and a Track run', () => {
  beforeEach(() => {
    getSystemStats.mockResolvedValue(STATS);
    useAuthStore.setState({ user: { id: 'me' } } as never);
  });
  afterEach(() => useTrackingStore.getState().reset());

  const run = (over: Partial<TrackingRun>) =>
    ({
      id: 'r',
      created_by_id: 'me',
      status: 'running',
      frames_done: 30,
      frames_total: 120,
      waiting_for: null,
      ...over,
    }) as TrackingRun;

  it('shows how many jobs are ahead of it in the AI queue, as for a propagation', async () => {
    useTrackingStore.setState({ runs: [run({ ai_ahead: 2 })] });
    render(<SystemStatsBar />);
    expect(await screen.findByText('Your tracking waits: 2 ahead of you')).toBeInTheDocument();
  });

  it('says when it is paused, why, and for how many people', async () => {
    useTrackingStore.setState({
      runs: [run({ waiting_for: 'Paused: 2 people are using AI Segment or Propagate' })],
    });
    const { unmount } = render(<SystemStatsBar />);
    // The hover says when it goes on.
    expect(
      (
        await screen.findByText(
          'Your tracking is paused: 2 people are using AI Segment or Propagate',
        )
      ).closest('[title]'),
    ).toHaveAttribute(
      'title',
      'Paused: 2 people are using AI Segment or Propagate. It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.',
    );
    unmount();
    useTrackingStore.setState({
      runs: [run({ waiting_for: 'Paused while you use AI Segment or Propagate' })],
    });
    render(<SystemStatsBar />);
    expect(
      await screen.findByText('Your tracking is paused while you use AI Segment or Propagate'),
    ).toBeInTheDocument();
  });

  it("shows the progress of the user's own run", async () => {
    useTrackingStore.setState({ runs: [run({})] });
    render(<SystemStatsBar />);
    expect(await screen.findByText('Your tracking 25%')).toBeInTheDocument();
  });

  // The time left includes the time spent waiting for turns. Without an
  // estimate, the bar names the runs it takes turns with instead.
  it('shows the time left (turns included), or the turns when there is no estimate', async () => {
    useTrackingStore.setState({ runs: [run({ turns_with: 2, seconds_left: 1800 })] });
    const { unmount } = render(<SystemStatsBar />);
    const line = await screen.findByText('Your tracking 25%, about 30 minutes left');
    expect(line.getAttribute('title')).toMatch(/^Taking turns with 2 other runs/);
    unmount();
    useTrackingStore.setState({ runs: [run({ turns_with: 2, seconds_left: null })] });
    render(<SystemStatsBar />);
    expect(
      await screen.findByText('Your tracking 25%, taking turns with 2 other runs'),
    ).toBeInTheDocument();
  });

  it('says when a run waiting for its turn starts', async () => {
    useTrackingStore.setState({
      runs: [run({ status: 'queued', frames_done: 0, turns_with: 1, starts_in: 480 })],
    });
    render(<SystemStatsBar />);
    expect(
      await screen.findByText(
        'Your tracking waits for its turn: 1 other run, starts in about 8 minutes',
      ),
    ).toBeInTheDocument();
  });

  it("says when it waits, and nothing of anyone else's run", async () => {
    useTrackingStore.setState({ runs: [run({ status: 'queued' })] });
    const { unmount } = render(<SystemStatsBar />);
    expect(await screen.findByText('Your tracking waits: starting shortly')).toBeInTheDocument();
    unmount();
    useTrackingStore.setState({ runs: [run({ created_by_id: 'other' })] });
    render(<SystemStatsBar />);
    await waitFor(() => expect(getSystemStats).toHaveBeenCalled());
    expect(screen.queryByText(/Your tracking/)).toBeNull();
  });
});

// A Detect run shows there too, as a Track run does.
describe('SystemStatsBar and a Detect run', () => {
  beforeEach(() => getSystemStats.mockResolvedValue(STATS));
  afterEach(() => vi.clearAllMocks());

  const run = (over: Partial<DetectionRun>) =>
    ({
      id: 'd',
      status: 'running',
      frames_done: 45,
      frames_total: 90,
      waiting_for: null,
      ...over,
    }) as DetectionRun;

  it('shows its progress in place of the ready/busy status', async () => {
    render(<SystemStatsBar detection={run({})} />);
    expect(await screen.findByText('Your detection 50%')).toBeInTheDocument();
    expect(screen.queryByText('AI ready')).toBeNull();
  });

  it('says the time left once the server knows it', async () => {
    render(<SystemStatsBar detection={run({ seconds_left: 300 })} />);
    expect(await screen.findByText('Your detection 50%, about 5 minutes left')).toBeInTheDocument();
  });

  it('says when it waits, and why when it knows', async () => {
    const { unmount } = render(<SystemStatsBar detection={run({ status: 'queued' })} />);
    expect(await screen.findByText('Your detection waits: starting shortly')).toBeInTheDocument();
    unmount();
    const { unmount: unmount2 } = render(
      <SystemStatsBar detection={run({ waiting_for: 'Waiting for the AI service…' })} />,
    );
    expect(
      await screen.findByText('Your detection: waiting for the AI service…'),
    ).toBeInTheDocument();
    unmount2();
    render(
      <SystemStatsBar
        detection={run({ waiting_for: 'Paused: 1 person is using AI Segment or Propagate' })}
      />,
    );
    expect(
      (
        await screen.findByText(
          'Your detection is paused: 1 person is using AI Segment or Propagate',
        )
      ).closest('[title]'),
    ).toHaveAttribute(
      'title',
      'Paused: 1 person is using AI Segment or Propagate. It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.',
    );
  });

  it('says nothing of a run that has ended', async () => {
    render(<SystemStatsBar detection={run({ status: 'done' })} />);
    expect(await screen.findByText('AI ready')).toBeInTheDocument();
    expect(screen.queryByText(/Your detection/)).toBeNull();
  });
});

/** A TotalSegmentator run shows in the bar with its percent, like the other
 *  AI jobs. */
describe('your TotalSegmentator run in the bar', () => {
  beforeEach(() => getSystemStats.mockResolvedValue(STATS));
  afterEach(() => vi.clearAllMocks());
  const seg = (over: Partial<SegmentRun>) =>
    ({
      id: 's1',
      status: 'running',
      stage: 'Finding the organs',
      progress: 0.45,
      waiting_for: null,
      ...over,
    }) as SegmentRun;

  it('shows its percent in green while it runs, as detection', async () => {
    render(<SystemStatsBar segment={seg({})} />);
    const line = await screen.findByText('Your TotalSegmentator 45%');
    expect(line.className).toContain('text-green-400');
    expect(line.getAttribute('title')).toContain('Finding the organs');
  });

  it('says the time left beside its percent', async () => {
    render(<SystemStatsBar segment={seg({ seconds_left: 90 })} />);
    expect(
      await screen.findByText('Your TotalSegmentator 45%, about 2 minutes left'),
    ).toBeInTheDocument();
  });

  it('shows it in amber while it waits, and hides it once it has ended', async () => {
    const { unmount } = render(
      <SystemStatsBar
        segment={seg({ status: 'queued', waiting_for: 'Waiting for TotalSegmentator…' })}
      />,
    );
    expect((await screen.findByText('Waiting for TotalSegmentator…')).className).toContain(
      'text-amber-400',
    );
    unmount();
    render(<SystemStatsBar segment={seg({ status: 'done', progress: 1 })} />);
    expect(await screen.findByText('AI ready')).toBeInTheDocument();
    expect(screen.queryByText(/TotalSegmentator/)).toBeNull();
  });
});
