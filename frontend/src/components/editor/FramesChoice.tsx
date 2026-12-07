import { useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';

/** Formats a frame rate with at most two decimals, e.g. "1" or "29.97". */
function rate(fps: number): string {
  return String(Math.round(fps * 100) / 100);
}

/**
 * On a sample with a reduced frame rate, chooses which frames SAM2 processes: the
 * sample's own frames, or every frame of the video. With every frame, shapes are
 * still kept on the sample's frames only. The same choice applies to Track and
 * Propagate. "Frames forward" and "frames back" count the sample's frames in both cases.
 */
export default function FramesChoice({ className }: { className?: string }) {
  const everyFrame = useEditorUIStore((s) => s.everyFrame);
  const setEveryFrame = useEditorUIStore((s) => s.setEveryFrame);
  const fps = usePlaybackStore((s) => s.fps);
  const kept = usePlaybackStore((s) => s.keyframes);
  const stride = kept && kept.length > 1 ? kept[1]! - kept[0]! : 1;
  const keysBack = useKeysBackAfterPick();
  return (
    <label className="block text-xs text-slate-500 dark:text-slate-400">
      SAM2 looks at
      <select
        className={className}
        data-own-keys
        value={everyFrame ? 'every' : 'sample'}
        {...keysBack.props}
        onChange={(e) => {
          setEveryFrame(e.target.value === 'every');
          keysBack.picked(e.currentTarget);
        }}
      >
        <option value="sample">This sample&apos;s frames ({rate(fps / stride)} fps)</option>
        <option value="every">
          Every frame ({rate(fps)} fps, {stride}× slower but more precise)
        </option>
      </select>
    </label>
  );
}
