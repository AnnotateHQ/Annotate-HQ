import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getAIStatus, type DetectorSize, type FinetuneSize } from '../api/ai';
import { FINETUNE_SIZES } from '../lib/finetuneSize';
import { yoloSizesFor } from '../lib/yoloTraining';
import type { WorkspaceKind } from '../types';

function useAIStatus() {
  return useQuery({
    queryKey: ['ai-status'],
    queryFn: getAIStatus,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  }).data;
}

/** Whether the AI service reports that it has no GPU. False while the status is unknown. */
function useNoGpu(): boolean {
  const data = useAIStatus();
  return data?.device != null && data.device !== 'cuda';
}

/**
 * Returns the base model to fine-tune SAM2 from, its setter, and the models to offer.
 *
 * The model is the user's choice if it is offered, otherwise Large, or Small when the AI
 * service has no GPU (the service refuses to train Large on the CPU). While the AI status is
 * loading, or if it never arrives, the default is Large; the service then makes the final check
 * and returns an error that explains a refusal.
 *
 * The models offered are those the service lists (Small and Large by default). MedSAM2
 * (research use only) is offered only in a CT scans workspace, because it was trained on
 * medical scans.
 */
export function useFinetuneSize(kind?: WorkspaceKind) {
  const status = useAIStatus();
  const noGpu = status?.device != null && status.device !== 'cuda';
  const offered = status?.finetune_sizes ?? ['small', 'large'];
  const sizes = FINETUNE_SIZES.filter(
    (s) => offered.includes(s.value) && (s.value !== 'medsam2' || kind === 'ct'),
  );
  const [chosen, setChosen] = useState<FinetuneSize | null>(null);
  const size: FinetuneSize =
    chosen && sizes.some((s) => s.value === chosen) ? chosen : noGpu ? 'small' : 'large';
  return [size, setChosen, sizes] as const;
}

/**
 * Returns the YOLO detector size to train (Small unless the user chose another), its setter,
 * and the sizes to offer. Without a GPU only Tiny and Small are offered, because the service
 * refuses the larger sizes there. A larger size chosen before the AI status arrived falls back
 * to Small.
 */
export function useYoloSize() {
  const sizes = yoloSizesFor(useNoGpu());
  const [chosen, setChosen] = useState<DetectorSize | null>(null);
  const size: DetectorSize = chosen && sizes.some((s) => s.value === chosen) ? chosen : 's';
  return { size, setSize: setChosen, sizes };
}
