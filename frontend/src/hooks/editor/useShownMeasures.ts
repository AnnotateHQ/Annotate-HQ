import { useMemo } from 'react';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import type { Measure } from '../../lib/scanMeasure';

/** The measurements the views and the list show: someone else's are left out
 *  while their layer is hidden in the Objects list. */
export function useShownMeasures(): Measure[] {
  const measures = useScanStore((s) => s.measures);
  const hidden = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  return useMemo(
    () => measures.filter((m) => !m.createdById || !hidden.has(m.createdById)),
    [measures, hidden],
  );
}
