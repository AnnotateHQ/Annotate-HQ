import { useState } from 'react';
import { useAnnotationStore } from '@/stores/editor';

/**
 * Shown in place of the editor's panels and picture when one of them stopped
 * because of an error. The annotations are kept in the editor's stores,
 * outside what stopped, so unsaved work is still there: the person can save
 * it, then try again.
 */
export default function EditorStopped({
  onSave,
  onRetry,
  saveError,
  tried,
}: {
  onSave: () => Promise<boolean>;
  onRetry: () => void;
  /** Why the last save failed, or null. */
  saveError: string | null;
  /** Trying again already stopped at the same error: reloading the page is
   *  then the way back. */
  tried: boolean;
}) {
  const unsaved = useAnnotationStore((s) => s.isDirty);
  const saving = useAnnotationStore((s) => s.isSaving);
  const [saved, setSaved] = useState(false);
  const next = tried ? 'reload the page' : 'try again';
  return (
    <div className="h-screen flex items-center justify-center bg-[#f0f0f0] dark:bg-gray-950 px-6">
      <div role="alert" className="max-w-md text-center">
        <h1 className="text-lg font-semibold text-slate-900 dark:text-white mb-2">
          Part of the editor stopped because of an error
        </h1>
        {tried && (
          <p className="text-sm text-slate-600 dark:text-slate-300 mb-2">
            It stopped again at the same place.
          </p>
        )}
        <p className="text-sm text-slate-600 dark:text-slate-300 mb-4">
          {unsaved
            ? `Your changes are still here, not saved yet. Save them, then ${next}.`
            : saved
              ? `Your changes are saved. To go on working, ${next}.`
              : `Nothing is waiting to be saved. To go on working, ${next}.`}
        </p>
        {saveError && <p className="text-sm text-red-700 dark:text-red-300 mb-4">{saveError}</p>}
        <div className="flex justify-center gap-2">
          <button
            className="btn-primary text-sm"
            disabled={!unsaved || saving}
            onClick={() => void onSave().then((ok) => setSaved(ok))}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button className="btn-secondary text-sm" onClick={onRetry}>
            Try again
          </button>
          {tried && (
            <button className="btn-secondary text-sm" onClick={() => window.location.reload()}>
              Reload the page
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
