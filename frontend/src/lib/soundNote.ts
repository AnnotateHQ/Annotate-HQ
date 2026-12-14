import type { Dataset } from '@/types';

/** Why a video plays without sound, shown in the editor beside the speed; null
 *  when it has sound. The reason processing gave is in the dataset's warning. */
export function noSoundText(
  ds: Pick<Dataset, 'has_sound' | 'keep_sound' | 'video_warning'>,
): string | null {
  if (ds.has_sound) return null;
  const said = ds.video_warning?.match(/No sound: [^.]*\./)?.[0];
  if (said) return said;
  if (!ds.keep_sound) return 'No sound: it was not kept at upload.';
  return 'No sound: this video has no sound track.';
}
