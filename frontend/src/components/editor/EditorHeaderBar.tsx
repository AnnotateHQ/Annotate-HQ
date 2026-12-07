import { useNavigate } from 'react-router';
import {
  ArrowLeft,
  Undo2,
  Redo2,
  Save,
  Loader2,
  Check,
  Clock,
  Eye,
  FileText,
  Info,
  Keyboard,
} from 'lucide-react';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import ImportExportMenu from './ImportExportMenu';
import { reviewerIdsOf } from '@/lib/assignments';
import { undoWithNotice } from '../../hooks/editor/undoWithNotice';
import { eventWords } from '@/lib/eventWords';
import type { ToolId, WorkspaceMode } from '../../stores/editor/types';
import type { Dataset, Sample } from '@/types';

interface Props {
  dataset: Dataset;
  /** Where the back arrow goes. Undefined only while the workspace/org lookup
   *  is still in flight; the button then falls back to browser history. */
  datasetHref?: string;
  sample: Sample;
  handleSave: () => Promise<unknown>;
  lastSaveTime: Date | null;
  saveError: string | null;
  priorSeconds: number;
  /** Owner, admin or manager (or superuser). Gates the Fine-tune mode. */
  canManage: boolean;
  setShowLabelPopover: (v: ToolId | null) => void;
  setShowSampleModal: (v: boolean) => void;
  setShowOntologyModal: (v: boolean) => void;
  setShowKeybinds: (v: boolean) => void;
}

/** Editor header row 1: navigation, save, workflow actions, mode selector, timer,
 *  dialogs, import/export. */
export default function EditorHeaderBar({
  dataset,
  datasetHref,
  sample,
  handleSave,
  lastSaveTime,
  saveError,
  priorSeconds,
  canManage,
  setShowLabelPopover,
  setShowSampleModal,
  setShowOntologyModal,
  setShowKeybinds,
}: Props) {
  const navigate = useNavigate();
  // The same refusal and notice as Ctrl+Z (undoWithNotice).
  const undo = () => undoWithNotice(false);
  const redo = () => undoWithNotice(true);
  const canUndo = useAnnotationStore((s) => s.undoStack.length > 0);
  const canRedo = useAnnotationStore((s) => s.redoStack.length > 0);
  const isDirty = useAnnotationStore((s) => s.isDirty);
  const isSaving = useAnnotationStore((s) => s.isSaving);
  // Nothing can be saved while the editor is read-only (a sample in review,
  // for its annotator, or saved annotations still loading), so Save is
  // disabled; the server would refuse the save with a 409. A frame that is
  // still loading blocks drawing for a moment (readOnlyTransient) but not
  // saving.
  const readOnly = useAnnotationStore((s) => s.readOnly && !s.readOnlyTransient);
  const readOnlyMessage = useAnnotationStore((s) => s.readOnlyMessage);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const sessionSeconds = useEditorUIStore((s) => s.sessionSeconds);
  const timerPaused = useEditorUIStore((s) => s.timerPaused);
  const currentUserId = useAuthStore((s) => s.user?.id);

  const formatSessionTime = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  // Switch to an annotation mode (Shapes, Events or Text): resets the active
  // tool/label + timeline filter for the chosen mode.
  const selectAnnotateMode = (newMode: WorkspaceMode) => {
    useEditorUIStore.getState().openMode(newMode);
    setShowLabelPopover(null);
  };

  // A CT scan marks slices rather than moments in time, so its events are
  // called slice marks.
  const isScan = dataset?.media_kind === 'ct';
  const words = eventWords(isScan);

  // Beside Save: a save refused or failed (the strip under the header says
  // why), edits not saved yet, or when the last save ended.
  const saveMark = saveError ? (
    <span
      className="text-xs font-medium text-red-600 dark:text-red-400 whitespace-nowrap"
      title={saveError}
    >
      Not saved
    </span>
  ) : isDirty ? (
    !isSaving && (
      <span className="text-xs text-amber-600 dark:text-amber-400 whitespace-nowrap">Unsaved</span>
    )
  ) : (
    lastSaveTime && (
      <span
        className="text-xs text-[#36424e] dark:text-slate-300 flex items-center gap-1 whitespace-nowrap"
        title={`Saved at ${lastSaveTime.toLocaleTimeString()}`}
      >
        <Check size={12} />
        <span className="hidden xl:inline">{lastSaveTime.toLocaleTimeString()}</span>
      </span>
    )
  );

  // One row that fits a 768 px window without squeezing the names or wrapping
  // a button: only the names may shrink, everything else keeps its width.
  // Below 1280 px Fine-tune and the save time show their icon, and the Mode
  // label, the separators and the word "(idle)" are left out; below 1024 px
  // the dataset's name and the clock are too, the reviewer badge is an eye,
  // and the gaps are narrower. A save error is told in the strip under the
  // header (EditorBanners), the header showing only "Not saved".
  return (
    <div className="flex items-center gap-1.5 lg:gap-2 bg-[#f1f5f9] dark:bg-gray-900 border-b border-[#cbd5e1] dark:border-slate-700 px-2 lg:px-3 h-11 flex-shrink-0">
      {/* Back button */}
      <button
        onClick={() => {
          if (datasetHref) void navigate(datasetHref);
          else void navigate(-1);
        }}
        className="p-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
        title="Back to dataset"
        aria-label="Back to dataset"
        // Where it leads, once known (until then it falls back to history).
        data-href={datasetHref}
      >
        <ArrowLeft size={16} />
      </button>

      {/* Dataset / Sample name (the sample's alone in a narrow window) */}
      <div className="flex items-center gap-2 min-w-0 lg:mr-2">
        <span
          className="hidden lg:inline text-sm font-medium text-gray-700 dark:text-gray-200 truncate max-w-[12.5rem]"
          title={dataset.name}
        >
          {dataset.name}
        </span>
        <span className="hidden lg:inline text-xs text-gray-400 dark:text-gray-500">/</span>
        <span
          className="text-xs text-gray-500 dark:text-gray-400 truncate max-w-[8.75rem]"
          title={sample.name}
        >
          {sample.name}
        </span>
      </div>

      {/* Reviewer mode badge. Annotators get no badge: they work blind by
          design, and a badge would only make them wonder what they are not
          seeing. A reviewer sees every annotator's layer at once, so the badge
          explains why the frame shows more shapes than they drew. */}
      {(() => {
        // reviewerIdsOf merges the assignment rows with the older
        // single-reviewer field, so samples that only have that field also
        // get the badge.
        const isReviewer = !!currentUserId && reviewerIdsOf(sample).includes(currentUserId);
        return isReviewer ? (
          <span
            className="flex flex-shrink-0 items-center text-[0.625rem] font-medium px-1 lg:px-1.5 py-0.5 rounded bg-purple-50 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 whitespace-nowrap"
            title="You are reviewing this sample. You see every annotator's layer; they each see only their own."
          >
            <Eye size={12} className="lg:hidden" role="img" aria-label="Reviewer" />
            <span className="hidden lg:inline">Reviewer</span>
            {/* A plain leading space is dropped at the start of a flex item. */}
            <span className="hidden 2xl:inline">&nbsp;mode</span>
          </span>
        ) : null;
      })()}

      <div className="hidden xl:block w-px h-5 bg-[#cbd5e1] dark:bg-slate-700" />

      {/* Undo / Redo */}
      <div className="flex flex-shrink-0 items-center gap-0.5 xl:mx-1">
        <button
          onClick={undo}
          disabled={!canUndo}
          className="p-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 hover:bg-white/60 dark:hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title="Undo (Ctrl+Z)"
          aria-label="Undo (Ctrl+Z)"
        >
          <Undo2 size={15} />
        </button>
        <button
          onClick={redo}
          disabled={!canRedo}
          className="p-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 hover:bg-white/60 dark:hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title="Redo (Ctrl+Shift+Z or Ctrl+Y)"
          aria-label="Redo (Ctrl+Shift+Z or Ctrl+Y)"
        >
          <Redo2 size={15} />
        </button>
      </div>

      <div className="hidden xl:block w-px h-5 bg-[#cbd5e1] dark:bg-slate-700 mx-1" />

      {/* Save button with status indicator */}
      <div className="flex flex-shrink-0 items-center gap-2">
        <button
          onClick={() => void handleSave()}
          data-testid="editor-save"
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-sm font-medium text-white whitespace-nowrap transition-colors ${
            isSaving
              ? 'bg-[#2c3640] dark:bg-brand-600 cursor-wait'
              : readOnly
                ? 'bg-[#36424e] dark:bg-brand-500 opacity-50 cursor-not-allowed'
                : isDirty
                  ? 'bg-[#36424e] dark:bg-brand-500 hover:bg-[#2c3640] dark:hover:bg-brand-400 ring-2 ring-[#c19c82]'
                  : 'bg-[#36424e] dark:bg-brand-500 hover:bg-[#2c3640] dark:hover:bg-brand-400'
          }`}
          disabled={isSaving || readOnly}
          title={readOnly && !isSaving ? readOnlyMessage : 'Save (Ctrl+S)'}
        >
          {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {isSaving ? 'Saving...' : 'Save'}
        </button>
        {saveMark}
      </div>

      {/* Mode switch: a segmented toggle between Shapes, Events and Text. */}
      <div className="flex flex-shrink-0 items-center gap-2">
        <span className="hidden xl:inline text-[0.625rem] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Mode
        </span>
        <div className="flex items-center gap-0.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-gray-800 p-0.5 shadow-sm">
          <button
            onClick={() => selectAnnotateMode('standard')}
            className={`rounded-md px-1.5 lg:px-2 xl:px-3 py-1 text-sm font-semibold whitespace-nowrap transition-colors ${
              workspaceMode === 'standard'
                ? 'bg-slate-700 dark:bg-slate-500 text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-gray-700'
            }`}
          >
            Shapes
          </button>
          <button
            onClick={() => selectAnnotateMode('events')}
            className={`rounded-md px-1.5 lg:px-2 xl:px-3 py-1 text-sm font-semibold whitespace-nowrap transition-colors ${
              workspaceMode === 'events'
                ? 'bg-slate-700 dark:bg-slate-500 text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-gray-700'
            }`}
          >
            {words.mode}
          </button>
          <button
            onClick={() => selectAnnotateMode('text')}
            className={`rounded-md px-1.5 lg:px-2 xl:px-3 py-1 text-sm font-semibold whitespace-nowrap transition-colors ${
              workspaceMode === 'text'
                ? 'bg-slate-700 dark:bg-slate-500 text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-gray-700'
            }`}
          >
            Text
          </button>
        </div>
      </div>

      <div className="flex-1" />

      {/* Session timer */}
      <div
        className={`flex flex-shrink-0 items-center gap-1.5 px-2.5 py-1.5 rounded border text-sm font-mono whitespace-nowrap transition-colors ${
          timerPaused
            ? 'bg-gray-100 dark:bg-gray-800 border-gray-300 dark:border-slate-600 text-gray-500 dark:text-gray-400'
            : 'bg-slate-100 dark:bg-gray-800 border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200'
        }`}
        title={`Your total time on this ${isScan ? 'scan' : 'video'}: ${formatSessionTime(priorSeconds + sessionSeconds)} (includes ${formatSessionTime(sessionSeconds)} this session). Time is yours alone and accumulates across sessions; it auto-pauses after 7s idle.`}
      >
        <Clock
          size={14}
          className={`hidden lg:block ${timerPaused ? 'text-gray-400 dark:text-gray-500' : 'text-slate-600 dark:text-slate-300'}`}
        />
        <span>{formatSessionTime(priorSeconds + sessionSeconds)}</span>
        {/* The word keeps its space while the timer runs (it is only made
            invisible). Otherwise, in a narrow window, the first click after a
            pause would wake the timer, remove the word and move the buttons
            next to it under the pointer, and the click would miss. */}
        <span
          className={`hidden xl:inline text-xs text-gray-400 dark:text-gray-500 ${timerPaused ? '' : 'invisible'}`}
          aria-hidden={!timerPaused}
          data-testid="timer-idle"
        >
          (idle)
        </span>
      </div>

      {/* Sample button */}
      <button
        onClick={() => setShowSampleModal(true)}
        className="flex flex-shrink-0 items-center gap-1 px-2 py-1.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-slate-600 rounded text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap hover:bg-gray-50 dark:hover:bg-gray-700"
        // The dialog shows the sample's status, its workflow buttons, and
        // its frames and video.
        title="Sample details and status"
        aria-label="Sample details and status"
      >
        <FileText size={14} />
        <span className="hidden xl:inline">Sample</span>
      </button>

      {/* Ontology button */}
      <button
        onClick={() => setShowOntologyModal(true)}
        className="flex flex-shrink-0 items-center gap-1 px-2 py-1.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-slate-600 rounded text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap hover:bg-gray-50 dark:hover:bg-gray-700"
        title="View ontology (label descriptions)"
      >
        <Info size={14} />
        <span className="hidden xl:inline">Ontology</span>
      </button>

      {/* Upload/Download dropdown */}
      <ImportExportMenu dataset={dataset} sample={sample} canManage={canManage} />

      <div className="hidden xl:block w-px h-5 bg-[#cbd5e1] dark:bg-slate-700" />

      {/* Keybinds */}
      <button
        onClick={() => setShowKeybinds(true)}
        className="p-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100 hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
        title="Keyboard shortcuts (F1)"
        aria-label="Keyboard shortcuts (F1)"
      >
        <Keyboard size={15} />
      </button>
    </div>
  );
}
