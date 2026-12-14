import { useId, useState } from 'react';
import { Filter, Check, Volume2, VolumeX } from 'lucide-react';
import { usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import FrameTimeline from './FrameTimeline';
import { clipNumber } from '@/lib/sampleClips';
import { useFrameNaming } from '@/lib/frameNaming';
import type { Label } from '../../api/labels';
import { eventWords } from '@/lib/eventWords';
import { useIsScan } from '@/stores/editor/scanStore';

const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4];

interface Props {
  labels: Label[];
}

/** Header row 2: frame jump, timeline filter, speed, keyboard legend, and the frame timeline. */
export default function EditorPlayerBar({ labels }: Props) {
  // Events on a video, slice marks on a CT scan.
  const words = eventWords(useIsScan());
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const totalFrames = usePlaybackStore((s) => s.totalFrames);
  const rangeStart = usePlaybackStore((s) => s.rangeStart);
  const rangeEnd = usePlaybackStore((s) => s.rangeEnd);
  const sampledNav = usePlaybackStore((s) => (s.keyframes?.length ?? 0) > 0 && !s.keptOnly);
  const clips = usePlaybackStore((s) => s.clips);
  const clipSources = usePlaybackStore((s) => s.clipSources);
  const playbackSpeed = usePlaybackStore((s) => s.playbackSpeed);
  const setPlaybackSpeed = usePlaybackStore((s) => s.setPlaybackSpeed);
  const soundAvailable = usePlaybackStore((s) => s.soundAvailable);
  const noSound = usePlaybackStore((s) => s.noSound);
  const soundMuted = usePlaybackStore((s) => s.soundMuted);
  const setSoundMuted = usePlaybackStore((s) => s.setSoundMuted);
  const soundVolume = usePlaybackStore((s) => s.soundVolume);
  const setSoundVolume = usePlaybackStore((s) => s.setSoundVolume);

  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const timelineFilterMode = useEditorUIStore((s) => s.timelineFilterMode);
  const setTimelineFilterMode = useEditorUIStore((s) => s.setTimelineFilterMode);
  const timelineCustomLabels = useEditorUIStore((s) => s.timelineCustomLabels);
  const setTimelineCustomLabels = useEditorUIStore((s) => s.setTimelineCustomLabels);

  const [frameInput, setFrameInput] = useState('');
  const [editingFrame, setEditingFrame] = useState(false);
  const [showTimelineFilter, setShowTimelineFilter] = useState(false);
  const frameInputId = useId();
  const speedId = useId();

  // After the "/": the last frame number this sample reaches, not the frame
  // count. Frames are numbered from 0 everywhere (this field, the timeline,
  // the object list, Home and End), so the last frame of a 600-frame video is
  // 599, and a whole video and a frame-range sample are shown the same way.
  const lastFrame = Math.max(0, totalFrames - 1);
  const rangeLast = rangeEnd != null ? Math.min(rangeEnd, lastFrame) : lastFrame;
  // A sample at a reduced frame rate reaches only its kept frames, so the
  // counter shows the last kept frame, where End stops (84 for a 90-frame
  // video kept at 5 of its 30 fps), not the video's last frame (89).
  const keptLast = usePlaybackStore((s) =>
    s.keptOnly && s.keyframes?.length ? s.keyframes[s.keyframes.length - 1]! : null,
  );
  const frameCounterMax = keptLast != null ? Math.min(keptLast, rangeLast) : rangeLast;

  // A CT scan calls its frames slices and counts them from 1 (lib/frameNaming).
  const naming = useFrameNaming();
  // On a CT scan the counter shows the scan's slice count after the "/", as
  // the view's overlay does ("Slice 70 / 112"). For a sample that covers only
  // some of the slices, the sample's own slice range is shown after it, so
  // "70 / 80" is not read as "70 of 80 slices".
  const scanCounted = naming.thing === 'scan';
  const sliceRange = scanCounted && !clips && (rangeStart > 0 || frameCounterMax < lastFrame);

  const handleFrameSubmit = () => {
    const typed = parseInt(frameInput, 10);
    const f = isNaN(typed) ? typed : naming.read(typed);
    if (!isNaN(f)) {
      // A frame typed in during playback stops playback on that frame
      // (VideoPlayer).
      const playback = usePlaybackStore.getState();
      playback.pauseForJump();
      playback.goToFrame(f); // clamped into the navigable window
    }
    setEditingFrame(false);
  };

  return (
    <div className="bg-[#f1f5f9] dark:bg-gray-900 border-b border-[#cbd5e1] dark:border-slate-700 px-3 py-2 flex-shrink-0">
      <div className="bg-white/50 dark:bg-gray-800/50 rounded-lg border border-[#cbd5e1] dark:border-slate-700 p-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2">
          {/* Frame input: the timeline and the keyboard are for navigating; this
              is for jumping to a specific frame number. */}
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={frameInputId}
              className="text-xs font-medium text-gray-900 dark:text-gray-100"
            >
              {naming.Word}:
            </label>
            {editingFrame ? (
              <input
                id={frameInputId}
                type="number"
                value={frameInput}
                onChange={(e) => setFrameInput(e.target.value)}
                onBlur={handleFrameSubmit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleFrameSubmit();
                  if (e.key === 'Escape') setEditingFrame(false);
                  // In Text mode the keys go back to the text box, so letters
                  // typed next are text, not editor shortcuts. The key itself is
                  // stopped, or the Enter would land in the box as a new line.
                  if ((e.key === 'Enter' || e.key === 'Escape') && workspaceMode === 'text') {
                    e.preventDefault();
                    useEditorUIStore.getState().askTextBox();
                  }
                }}
                className="w-16 px-1.5 py-0.5 bg-white dark:bg-gray-800 dark:[color-scheme:dark] border border-gray-300 dark:border-slate-600 rounded text-gray-900 dark:text-gray-100 text-sm text-center focus:outline-none focus:ring-1 focus:ring-[#36424e] dark:focus:ring-slate-400"
                autoFocus
              />
            ) : (
              <button
                onClick={() => {
                  setFrameInput(String(naming.show(currentFrame)));
                  setEditingFrame(true);
                }}
                className="px-1.5 py-0.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-slate-600 rounded text-sm text-center text-gray-900 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-700 font-mono tabular-nums min-w-[3rem]"
                title={`Click to edit ${naming.word}`}
              >
                {naming.show(currentFrame)}
              </button>
            )}
            <span
              data-testid="frame-counter-max"
              className="text-xs text-gray-800 dark:text-gray-100"
              title={`First ${naming.word} ${naming.show(rangeStart)}, last ${naming.word} ${naming.show(frameCounterMax)}`}
            >
              / {naming.show(scanCounted ? lastFrame : frameCounterMax)}
            </span>
            {sliceRange && (
              <span data-testid="slice-range" className="text-xs text-gray-800 dark:text-gray-100">
                ({naming.span(rangeStart, frameCounterMax)})
              </span>
            )}
            {clips &&
              (() => {
                const k = clipNumber(clips, currentFrame);
                // On a video joined from clips of other videos: the video this
                // clip comes from.
                const from = clipSources?.[k - 1];
                return (
                  <span
                    data-testid="clip-counter"
                    className="flex min-w-0 text-xs font-medium text-gray-800 dark:text-gray-100"
                    title={
                      from
                        ? `From ${from.name}, ${naming.word}s ${naming.show(from.first)} to ${naming.show(from.last)}`
                        : undefined
                    }
                  >
                    <span className="whitespace-nowrap">
                      {naming.thing === 'scan' ? 'Range' : 'Clip'} {k.toLocaleString()} of{' '}
                      {clips.length.toLocaleString()}
                    </span>
                    {from && (
                      <span
                        data-testid="clip-source"
                        className="ml-1 hidden max-w-[14rem] truncate font-normal sm:inline"
                      >
                        · {from.name}
                      </span>
                    )}
                  </span>
                );
              })()}
          </div>

          {/* Timeline filter */}
          <div className="relative">
            <button
              onClick={() => setShowTimelineFilter(!showTimelineFilter)}
              className={`flex items-center gap-1 px-2 py-1 rounded border text-xs font-medium transition-colors ${
                showTimelineFilter
                  ? 'bg-slate-200 dark:bg-slate-800 text-slate-950 dark:text-white border-slate-500 dark:border-slate-400'
                  : 'bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 border-gray-300 dark:border-slate-600 hover:bg-gray-50 dark:hover:bg-gray-700 hover:border-gray-400 dark:hover:border-slate-500 hover:text-gray-950 dark:hover:text-white'
              }`}
              title="Filter which labels appear on timeline"
            >
              <Filter size={12} />
              <span>
                Show:{' '}
                {timelineFilterMode === 'all'
                  ? 'all'
                  : timelineFilterMode === 'shapes'
                    ? 'shapes'
                    : timelineFilterMode === 'events'
                      ? words.many
                      : timelineFilterMode === 'text'
                        ? 'text'
                        : `${timelineCustomLabels.size} labels`}
              </span>
            </button>

            {showTimelineFilter && (
              <div className="absolute left-0 top-full mt-1 w-48 bg-white dark:bg-gray-800 rounded-lg shadow-lg border border-gray-200 dark:border-slate-700 z-50 py-1 max-h-60 overflow-y-auto">
                <div className="px-3 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 border-b border-gray-100 dark:border-slate-700">
                  Show on timeline:
                </div>
                <button
                  onClick={() => {
                    setTimelineFilterMode('all');
                    setTimelineCustomLabels(new Set());
                    setShowTimelineFilter(false);
                  }}
                  className={`w-full px-3 py-1.5 text-left text-xs hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 ${
                    timelineFilterMode === 'all'
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'text-gray-800 dark:text-gray-100 hover:text-gray-950 dark:hover:text-white'
                  }`}
                >
                  <Check
                    size={12}
                    className={timelineFilterMode === 'all' ? 'opacity-100' : 'opacity-0'}
                  />
                  All Labels
                </button>
                <button
                  onClick={() => {
                    setTimelineFilterMode('shapes');
                    setTimelineCustomLabels(new Set());
                    setShowTimelineFilter(false);
                  }}
                  className={`w-full px-3 py-1.5 text-left text-xs hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 ${
                    timelineFilterMode === 'shapes'
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'text-gray-800 dark:text-gray-100 hover:text-gray-950 dark:hover:text-white'
                  }`}
                >
                  <Check
                    size={12}
                    className={timelineFilterMode === 'shapes' ? 'opacity-100' : 'opacity-0'}
                  />
                  All Shapes
                </button>
                <button
                  onClick={() => {
                    setTimelineFilterMode('events');
                    setTimelineCustomLabels(new Set());
                    setShowTimelineFilter(false);
                  }}
                  className={`w-full px-3 py-1.5 text-left text-xs hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 ${
                    timelineFilterMode === 'events'
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'text-gray-800 dark:text-gray-100 hover:text-gray-950 dark:hover:text-white'
                  }`}
                >
                  <Check
                    size={12}
                    className={timelineFilterMode === 'events' ? 'opacity-100' : 'opacity-0'}
                  />
                  All {words.mode}
                </button>
                <button
                  onClick={() => {
                    setTimelineFilterMode('text');
                    setTimelineCustomLabels(new Set());
                    setShowTimelineFilter(false);
                  }}
                  className={`w-full px-3 py-1.5 text-left text-xs hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 ${
                    timelineFilterMode === 'text'
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'text-gray-800 dark:text-gray-100 hover:text-gray-950 dark:hover:text-white'
                  }`}
                >
                  <Check
                    size={12}
                    className={timelineFilterMode === 'text' ? 'opacity-100' : 'opacity-0'}
                  />
                  All Text
                </button>
                <div className="border-t border-gray-100 dark:border-slate-700 my-0.5" />
                {labels.map((label) => {
                  const isActive =
                    timelineFilterMode === 'custom' && timelineCustomLabels.has(label.id);
                  return (
                    <button
                      key={label.id}
                      onClick={() => {
                        setTimelineFilterMode('custom');
                        setTimelineCustomLabels((prev) => {
                          const next = new Set(timelineFilterMode === 'custom' ? prev : []);
                          if (next.has(label.id)) next.delete(label.id);
                          else next.add(label.id);
                          if (next.size === 0) {
                            setTimelineFilterMode('all');
                            return new Set();
                          }
                          return next;
                        });
                      }}
                      className={`w-full px-3 py-1.5 text-left text-xs hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-2 ${
                        isActive
                          ? 'text-slate-950 dark:text-white font-semibold'
                          : 'text-gray-800 dark:text-gray-100 hover:text-gray-950 dark:hover:text-white'
                      }`}
                    >
                      <Check size={12} className={isActive ? 'opacity-100' : 'opacity-0'} />
                      <span
                        className="w-2.5 h-2.5 rounded-sm shrink-0"
                        style={{ backgroundColor: label.color || '#888' }}
                      />
                      <span className="truncate">{label.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Keyboard legend: compact, on the same line as the frame input and filter */}
          <div className="flex items-center gap-x-3 text-[0.6875rem] text-gray-800 dark:text-gray-100">
            <KeyHint keys="Space" label="Play / pause" />
            <KeyHint keys="Q/E" label={`Prev / next ${naming.word}`} />
            {workspaceMode === 'text' && <KeyHint keys="Tab" label={`Next ${naming.word}`} />}
            <KeyHint
              keys="A/D"
              label={sampledNav ? `Prev / next sampled ${naming.word}` : 'Prev / next annotation'}
            />
            <KeyHint keys="W" label="Confirm / reuse last tool" />
            <KeyHint keys="R" label="Delete annotation" />
          </div>

          <div className="flex-1" />

          {/* Sound, when the video has some: mute and volume. */}
          {soundAvailable && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setSoundMuted(!soundMuted)}
                aria-pressed={soundMuted}
                aria-label="Mute"
                title={soundMuted ? 'Unmute' : 'Mute'}
                className="p-0.5 rounded text-gray-900 dark:text-gray-100 hover:bg-gray-200 dark:hover:bg-gray-700"
              >
                {soundMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={soundMuted ? 0 : soundVolume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setSoundVolume(v);
                  if (soundMuted && v > 0) setSoundMuted(false);
                }}
                // Let go of the focus after a drag, so Space and the other
                // shortcuts work again at once (the editor leaves keys to a
                // focused field).
                onPointerUp={(e) => e.currentTarget.blur()}
                aria-label="Volume"
                title="Volume"
                className="w-16 accent-slate-600 dark:accent-slate-300"
              />
            </div>
          )}

          {/* No sound: said, with the reason on hover, so it is not taken for a fault. */}
          {!soundAvailable && noSound && (
            <span
              className="flex items-center gap-1 text-[0.6875rem] text-gray-500 dark:text-gray-400 whitespace-nowrap"
              title={noSound}
            >
              <VolumeX size={16} aria-hidden />
              No sound
            </span>
          )}

          {/* Speed control */}
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={speedId}
              className="text-xs font-medium text-gray-900 dark:text-gray-100"
            >
              Speed:
            </label>
            <select
              id={speedId}
              value={playbackSpeed}
              onChange={(e) => setPlaybackSpeed(parseFloat(e.target.value))}
              className="px-1.5 py-0.5 bg-white dark:bg-gray-800 dark:[color-scheme:dark] border border-gray-300 dark:border-slate-600 rounded text-xs text-gray-900 dark:text-gray-100"
            >
              {SPEED_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {s}x
                </option>
              ))}
            </select>
          </div>

          <span className="text-[0.6875rem] text-slate-900 dark:text-white font-medium whitespace-nowrap">
            <kbd className="px-1.5 py-0.5 bg-slate-200 dark:bg-slate-800 border border-slate-400 dark:border-slate-500 rounded text-[0.625rem]">
              F1
            </kbd>{' '}
            all shortcuts
          </span>
        </div>

        {/* Timeline canvas */}
        <div className="w-full">
          <FrameTimeline
            visibleLabelIds={
              timelineFilterMode === 'all'
                ? null
                : timelineFilterMode === 'shapes'
                  ? new Set(labels.filter((l) => l.label_type === 'shape').map((l) => l.id))
                  : timelineFilterMode === 'events'
                    ? new Set(labels.filter((l) => l.label_type === 'event').map((l) => l.id))
                    : timelineFilterMode === 'text'
                      ? new Set(labels.filter((l) => l.label_type === 'text').map((l) => l.id))
                      : timelineCustomLabels.size > 0
                        ? timelineCustomLabels
                        : null
            }
            allLabels={labels}
            emptyText={
              timelineFilterMode === 'shapes'
                ? 'No shapes defined in the workspace'
                : timelineFilterMode === 'events'
                  ? `No ${words.many} defined in the workspace`
                  : timelineFilterMode === 'text'
                    ? 'No text labels defined in the workspace'
                    : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}

/** A compact key and label hint used in the always-visible keyboard legend. */
function KeyHint({ keys, label }: { keys: string; label: string }) {
  return (
    <span className="flex items-center gap-1">
      <kbd className="px-1.5 py-0.5 bg-white dark:bg-gray-800 border border-gray-400 dark:border-slate-500 rounded text-[0.625rem] font-mono text-gray-900 dark:text-gray-100">
        {keys}
      </kbd>
      <span>{label}</span>
    </span>
  );
}
