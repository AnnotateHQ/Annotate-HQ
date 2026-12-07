import { useCallback, useRef, useState } from 'react';

/**
 * The save state the page shows: the last error, the time of the last
 * successful save, and whether the last save was refused as stale (with how
 * much of it was stored first) or got no response at all.
 */
export function useSaveStatus() {
  const [saveError, setSaveErrorState] = useState<string | null>(null);
  // A copy for the save function, which cannot wait for a render: a save with
  // nothing to send skips the server unless the last save failed.
  const saveErrorRef = useRef<string | null>(null);
  const setSaveError = useCallback((error: string | null) => {
    saveErrorRef.current = error;
    setSaveErrorState(error);
  }, []);
  // The last save error was an access refusal (for example "Not a member of
  // this organization"). It is cleared once access is back.
  const saveRefusedRef = useRef(false);
  const [lastSaveTime, setLastSaveTime] = useState<Date | null>(null);
  // The last save was refused because this page's copy is older than the
  // server's (another tab or device saved meanwhile).
  const [staleSave, setStaleSave] = useState(false);
  // How much of a save sent in several requests was stored before one request
  // was refused as stale, as [stored, total].
  const [storedBeforeStale, setStoredBeforeStale] = useState<[number, number] | null>(null);
  // The last save got no response (a dropped connection or a timeout). It may
  // still have been stored, in which case a later stale refusal is probably
  // caused by this page's own earlier save.
  const [lastSaveUncertain, setLastSaveUncertain] = useState(false);

  /** Called after a successful save or a fresh load: nothing is stale or
   *  uncertain any more. */
  const clearDoubts = useCallback(() => {
    setStaleSave(false);
    setLastSaveUncertain(false);
  }, []);
  /** Called on a sample change: the previous sample's save state no longer applies. */
  const resetForSample = useCallback(() => {
    setSaveError(null);
    setLastSaveTime(null);
    clearDoubts();
  }, [setSaveError, clearDoubts]);

  return {
    saveError,
    saveErrorRef,
    setSaveError,
    saveRefusedRef,
    lastSaveTime,
    setLastSaveTime,
    staleSave,
    setStaleSave,
    storedBeforeStale,
    setStoredBeforeStale,
    lastSaveUncertain,
    setLastSaveUncertain,
    clearDoubts,
    resetForSample,
  };
}

export type SaveStatus = ReturnType<typeof useSaveStatus>;
