import { frameNaming } from '../../lib/frameNaming';
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { createReview } from '../../api/reviews';
import { useMutateOnce } from '../../hooks/useMutateOnce';

interface Props {
  sampleId: string | undefined;
}

/** Inline "New Issue" dialog shown after drawing a region with the issue tool. */
export default function IssueDialog({ sampleId }: Props) {
  const showIssueDialog = useEditorUIStore((s) => s.showIssueDialog);
  const pendingIssueRegion = useEditorUIStore((s) => s.pendingIssueRegion);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const queryClient = useQueryClient();
  const [issueText, setIssueText] = useState('');
  const titleId = useId();

  const close = () => {
    setIssueText('');
    useEditorUIStore.getState().setShowIssueDialog(false);
    useEditorUIStore.getState().setPendingIssueRegion(null);
  };
  const createMut = useMutation({
    mutationFn: createReview,
    onSuccess: (_issue, sent) => {
      void queryClient.invalidateQueries({ queryKey: ['reviews', sent.sample_id] });
      close();
    },
    // Shows the server's reason (for example, the video is being replaced)
    // rather than a bare "failed". The typed text stays.
    onError: (err) =>
      useToastStore
        .getState()
        .add('error', extractErrorMessage(err, 'Failed to create issue'), { cause: err }),
  });
  // One request for a double click on Submit.
  const create = useMutateOnce(createMut);

  if (!showIssueDialog || !pendingIssueRegion) return null;

  const submit = () => {
    if (!sampleId || !issueText.trim()) return;
    create({
      sample_id: sampleId,
      text: issueText.trim(),
      frame_number: currentFrame,
      region: pendingIssueRegion,
    });
  };

  return (
    // Marked as a dialog for assistive technology, since it takes the focus and the keys.
    <div
      role="dialog"
      aria-labelledby={titleId}
      className="absolute top-2 left-1/2 -translate-x-1/2 bg-white dark:bg-gray-800 border border-amber-300 dark:border-amber-700 rounded-lg shadow-lg z-50 w-80"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="px-3 py-2 border-b border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 rounded-t-lg flex items-center justify-between">
        <span id={titleId} className="text-sm font-medium text-amber-800 dark:text-amber-200">
          New Issue
        </span>
        <span className="text-[0.625rem] text-amber-600 dark:text-amber-400">
          {frameNaming().Word} {frameNaming().show(currentFrame)}
        </span>
      </div>
      <div className="p-3">
        <textarea
          autoFocus
          value={issueText}
          onChange={(e) => setIssueText(e.target.value)}
          placeholder="Describe the issue…"
          aria-label="Issue description"
          className="w-full border border-gray-300 dark:border-slate-600 rounded px-2 py-1.5 text-sm resize-none focus:outline-none focus:ring-1 focus:ring-amber-400"
          rows={3}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) close();
            e.stopPropagation();
          }}
        />
        <div className="flex justify-end gap-2 mt-2">
          <button
            className="px-3 py-1 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
            onClick={close}
          >
            Cancel
          </button>
          <button
            disabled={!issueText.trim() || createMut.isPending}
            className="px-3 py-1 text-xs bg-amber-500 text-white rounded hover:bg-amber-600 disabled:opacity-40"
            onClick={submit}
          >
            Submit
          </button>
        </div>
      </div>
    </div>
  );
}
