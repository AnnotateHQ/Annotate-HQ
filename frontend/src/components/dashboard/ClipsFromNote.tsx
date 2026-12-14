import type { ClipSource } from '../../api/ai';
import { namesInWords } from '../../lib/yoloTraining';

/** In a list of samples to train on or export, under a video joined from
 *  clips: the videos its clips come from. They hold the same pictures, so
 *  the video goes to training or validation with them. */
export default function ClipsFromNote({ from }: { from?: ClipSource[] }) {
  if (!from?.length) return null;
  const names = from.map((f) => f.name || 'a deleted video');
  return (
    <span
      className="block text-amber-600"
      title={`Same pictures as in ${namesInWords(names)}: kept on the same side as ${
        from.length === 1 ? 'it' : 'them'
      } in training and validation.`}
    >
      {from.length === 1 ? `Clips from ${names[0]}` : `Clips from ${from.length} videos`}
    </span>
  );
}
