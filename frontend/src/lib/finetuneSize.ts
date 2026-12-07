import type { BaseSize, FinetuneSize, Sam2Size } from '../api/ai';
import { formatNumber } from './formatNumber';

/** The models a SAM2 model can be fine-tuned from, the default first. MedSAM2
 *  is offered only when the AI service enables its research models. */
export const FINETUNE_SIZES: { value: FinetuneSize; label: string }[] = [
  { value: 'large', label: 'Large (the heavy model, needs a GPU)' },
  { value: 'small', label: 'Small (faster to train)' },
  { value: 'medsam2', label: 'MedSAM2 (medical images, research only)' },
];

/** A one-sentence explanation of each choice, shown under it. */
export const FINETUNE_SIZE_HELP: Record<FinetuneSize, string> = {
  small:
    'Trains in minutes on a GPU, an hour or more without one. A saved model takes about 180 MB.',
  large:
    'The same model AI Segment uses by default. Training takes several times longer, and a ' +
    'saved model takes about 900 MB.',
  medsam2:
    'A small SAM2 retrained on CT, MRI and ultrasound. Its licence allows research and ' +
    'education only, not customer work. A saved model takes about 160 MB.',
};

/** The model's name as the training dialogs show it. */
export const FINETUNE_SIZE_NAME: Record<FinetuneSize, string> = {
  small: 'hiera_small',
  large: 'hiera_large',
  medsam2: 'MedSAM2',
};

/** A SAM2 model's size in one word, for the lists that choose a model. Models trained before
 *  the size could be chosen have no size, and are small. */
export function sizeName(size: Sam2Size | null | undefined): string {
  if (size === 'medsam2') return 'MedSAM2';
  if (size === 'tiny') return 'Tiny';
  if (size === 'base_plus') return 'Base+';
  return size === 'large' ? 'Large' : 'Small';
}

/** A built-in model's name in the lists that choose a model. */
export function baseModelName(size: BaseSize): string {
  return size === 'surgisam2' ? 'SurgiSAM2' : `SAM2 ${sizeName(size)}`;
}

/** The model a shape label segments with when it is not base SAM2: a model trained or uploaded
 *  for it, or SurgiSAM2 (the label's own choice, else the workspace's). Null on base SAM2. The
 *  editor marks such a label as tuned. */
export function tunedModelName(
  labelId: string,
  tuned: Record<string, { name: string }>,
  sizes: Record<string, BaseSize>,
  workspaceSize: BaseSize,
): string | null {
  const model = tuned[labelId];
  if (model) return model.name;
  return (sizes[labelId] ?? workspaceSize) === 'surgisam2' ? baseModelName('surgisam2') : null;
}

/** A built-in model in a sentence, as in "Model: base SAM2, Large." */
export function baseModelPhrase(size: BaseSize): string {
  return size === 'surgisam2' ? 'SurgiSAM2' : `base SAM2, ${sizeName(size)}`;
}

/** What SurgiSAM2 is for, shown under its name where a model is chosen. */
export const SURGISAM2_DESCRIPTION =
  'Anatomy only: organs and tissues from 5 public surgical datasets. Weaker than base SAM2 on ' +
  'instruments.';

/** A model's size label for its card. Models trained before the size could be
 *  chosen have no size, and are small. */
export function sizeTag(size: Sam2Size | null | undefined): string {
  if (size === 'medsam2') return 'MedSAM2, research only · ';
  if (size === 'tiny') return 'Tiny model · ';
  if (size === 'base_plus') return 'Base+ model · ';
  return size === 'large' ? 'Large model · ' : 'Small model · ';
}

/** The counts a model's record gives of the examples it was sent. */
interface ExampleCounts {
  /** Every example sent, the ones kept aside to check the model included. */
  num_frames?: number | null;
  /** The examples it trained on, and the ones kept aside (absent when the
   *  record does not give them). */
  train_frames?: number | null;
  val_frames?: number | null;
}

/** How many examples or frames a model trained on: those it was sent, less
 *  those kept aside to check it. */
export function trainedOn(m: ExampleCounts): number | null {
  return (
    m.train_frames ??
    (m.num_frames != null && m.val_frames != null ? m.num_frames - m.val_frames : m.num_frames) ??
    null
  );
}

/** How many examples a SAM2 model trained on, for its card: "12 training
 *  examples". An example is one object on one frame, so a frame with three
 *  objects counts three. The examples kept aside to check the model are not
 *  counted, so the card agrees with what the training said. */
export function trainingExamples(m: ExampleCounts): string {
  const n = trainedOn(m);
  if (n == null) return '– training examples';
  return `${formatNumber(n)} training example${n === 1 ? '' : 's'}`;
}

/** The SAM2 variants an uploaded file can be, largest first, as the upload
 *  form offers them (MedSAM2 only when the AI service enables it). */
export const UPLOAD_SIZES: { value: Sam2Size; label: string }[] = [
  { value: 'large', label: 'SAM2.1 Large' },
  { value: 'base_plus', label: 'SAM2.1 Base+' },
  { value: 'small', label: 'SAM2.1 Small' },
  { value: 'tiny', label: 'SAM2.1 Tiny' },
  { value: 'medsam2', label: 'MedSAM2 (research only)' },
];
