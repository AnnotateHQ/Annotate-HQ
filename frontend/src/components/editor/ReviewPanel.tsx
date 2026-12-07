import { frameNaming } from '../../lib/frameNaming';
import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { MessageSquare, CheckCircle2, Circle, Send, Plus, Trash2, X } from 'lucide-react';
import {
  listReviews,
  createReview,
  resolveReview,
  addComment,
  deleteReview,
} from '../../api/reviews';
import { usePlaybackStore } from '../../stores/editor';
import { useEditorUIStore } from '../../stores/editor/editorUIStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { useAuthStore } from '../../stores/authStore';
import type { Review } from '../../types';
import { formatDate } from '@/lib/time';
import { useMutateOnce } from '../../hooks/useMutateOnce';
import ConfirmDialog from '../ui/ConfirmDialog';

interface Props {
  sampleId: string;
  /** True when the user may resolve any issue (the sample's reviewers and
   *  managers). Other users resolve only their own issues, and only an issue's
   *  author may delete it. These rules match the server's. */
  canResolveAny: boolean;
}

export default function ReviewPanel({ sampleId, canResolveAny }: Props) {
  const queryClient = useQueryClient();
  const currentUserId = useAuthStore((s) => s.user?.id);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);

  const [showNew, setShowNew] = useState(false);
  const [newText, setNewText] = useState('');
  const [pinToFrame, setPinToFrame] = useState(true);
  const [filter, setFilter] = useState<'all' | 'open' | 'resolved'>('all');
  const selectedIssueId = useEditorUIStore((s) => s.selectedIssueId);
  const setSelectedIssueId = useEditorUIStore((s) => s.setSelectedIssueId);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Auto-expand when an issue is clicked on canvas. The click is then cleared from the store.
  if (selectedIssueId && expandedId !== selectedIssueId) setExpandedId(selectedIssueId);
  React.useEffect(() => {
    if (selectedIssueId) setSelectedIssueId(null);
  }, [selectedIssueId, setSelectedIssueId]);
  const [commentText, setCommentText] = useState('');

  const toast = useToastStore((s) => s.add);

  const { data: reviews = [] } = useQuery({
    queryKey: ['reviews', sampleId],
    queryFn: () => listReviews(sampleId),
    enabled: !!sampleId,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['reviews', sampleId] });

  /** Shows the server's reason. For an issue deleted in the meantime (for example
   *  by its author in another tab), it also fetches the list again, so the issue
   *  leaves the panel instead of failing again on the next try. */
  const refused = (err: unknown, what: string, fallback: string) => {
    if (httpStatus(err) === 404) {
      toast('error', `This issue was deleted meanwhile, so ${what}.`);
      void invalidate();
      return;
    }
    toast('error', extractErrorMessage(err, fallback), { cause: err });
  };

  const createMut = useMutation({
    mutationFn: () =>
      createReview({
        sample_id: sampleId,
        text: newText,
        frame_number: pinToFrame ? currentFrame : null,
      }),
    onSuccess: () => {
      void invalidate();
      setShowNew(false);
      setNewText('');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to create review'), { cause: err }),
  });

  const resolveMut = useMutation({
    mutationFn: ({ id, resolved }: { id: string; resolved: boolean }) =>
      resolveReview(id, resolved),
    onSuccess: invalidate,
    onError: (err) => refused(err, 'it could not be changed', 'Failed to update the issue'),
  });

  const commentMut = useMutation({
    mutationFn: ({ reviewId, text }: { reviewId: string; text: string }) =>
      addComment(reviewId, text),
    onSuccess: () => {
      void invalidate();
      setCommentText('');
    },
    onError: (err) => refused(err, 'your comment was not added', 'Failed to add comment'),
  });

  // One request for a double click, or two quick Enters.
  const create = useMutateOnce(createMut);
  const comment = useMutateOnce(commentMut);
  const createOnce = () => {
    if (newText.trim()) create();
  };
  const commentOnce = (reviewId: string) => {
    if (commentText.trim()) comment({ reviewId, text: commentText });
  };

  const deleteMut = useMutation({
    mutationFn: deleteReview,
    onSuccess: () => {
      void invalidate();
      setExpandedId(null);
    },
    onError: (err) => refused(err, 'there is nothing left to delete', 'Failed to delete the issue'),
  });
  // The issue whose deletion is being asked about.
  const [deleting, setDeleting] = useState<string | null>(null);

  const filtered = reviews.filter((r: Review) => {
    if (filter === 'open') return !r.resolved;
    if (filter === 'resolved') return r.resolved;
    return true;
  });

  const openCount = reviews.filter((r: Review) => !r.resolved).length;

  return (
    <div className="flex flex-col h-full text-sm">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-slate-700">
        <div className="flex items-center gap-2">
          <MessageSquare size={14} className="text-gray-500 dark:text-gray-400" />
          <span className="font-medium text-gray-700 dark:text-gray-200">Issues</span>
          {openCount > 0 && (
            <span className="text-[0.625rem] bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 px-1.5 py-0.5 rounded-full font-medium">
              {openCount} open
            </span>
          )}
        </div>
        <button
          onClick={() => setShowNew(true)}
          className="p-1 rounded text-gray-400 dark:text-gray-500 hover:text-gray-700 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
          title="New issue"
          aria-label="New issue"
        >
          <Plus size={14} />
        </button>
      </div>

      {/* Filter */}
      <div className="flex gap-1 px-3 py-1.5 border-b border-gray-200 dark:border-slate-700">
        {(['all', 'open', 'resolved'] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-2 py-0.5 rounded text-[0.6875rem] font-medium transition-colors ${
              filter === f
                ? 'bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-100'
                : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-100'
            }`}
          >
            {f === 'all'
              ? `All (${reviews.length})`
              : f === 'open'
                ? `Open (${openCount})`
                : `Resolved (${reviews.length - openCount})`}
          </button>
        ))}
      </div>

      {/* New issue form */}
      {showNew && (
        <div className="px-3 py-2 border-b border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-gray-900 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-600 dark:text-gray-300">New Issue</span>
            <button
              onClick={() => setShowNew(false)}
              aria-label="Close"
              className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-100"
            >
              <X size={12} />
            </button>
          </div>
          <textarea
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            placeholder="Describe the issue…"
            aria-label="Issue description"
            className="w-full bg-white dark:bg-gray-950 border border-gray-300 dark:border-slate-600 rounded px-2 py-1.5 text-xs text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 resize-none focus:outline-none focus:border-brand-500"
            rows={3}
            autoFocus
          />
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-1.5 text-[0.6875rem] text-gray-500 dark:text-gray-400 cursor-pointer">
              <input
                type="checkbox"
                checked={pinToFrame}
                onChange={(e) => setPinToFrame(e.target.checked)}
                className="rounded border-gray-300 dark:border-slate-600 bg-white dark:bg-gray-900 text-brand-600 dark:text-brand-200 focus:ring-0 focus:ring-offset-0"
              />
              Pin to {frameNaming().word} {frameNaming().show(currentFrame)}
            </label>
            <button
              onClick={createOnce}
              disabled={!newText.trim() || createMut.isPending}
              className="px-2.5 py-1 bg-brand-600 hover:bg-brand-700 text-white disabled:opacity-50 rounded text-[0.6875rem] font-medium transition-colors"
            >
              Create
            </button>
          </div>
        </div>
      )}

      {/* Review list */}
      <div className="flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="px-3 py-8 text-center text-gray-400 dark:text-gray-500 text-xs">
            {reviews.length === 0 ? 'No issues yet' : 'No matching issues'}
          </div>
        ) : (
          filtered.map((r: Review) => (
            <div
              key={r.id}
              className={`border-b border-gray-200 dark:border-slate-700 border-l-[3px] ${
                r.resolved ? 'border-l-gray-200 dark:border-l-gray-600' : 'border-l-[#ff7300]'
              }`}
            >
              {/* Issue header */}
              <button
                onClick={() => {
                  if (expandedId === r.id) {
                    setExpandedId(null);
                    return;
                  }
                  // Opening an issue pinned to a frame shows that frame.
                  setExpandedId(r.id);
                  if (r.frame_number !== null) {
                    usePlaybackStore.getState().goToFrame(r.frame_number);
                  }
                }}
                className="w-full flex items-start gap-2 px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors text-left"
              >
                {r.resolved ? (
                  <CheckCircle2
                    size={14}
                    className="text-green-600 dark:text-green-400 mt-0.5 flex-shrink-0"
                  />
                ) : (
                  <Circle size={14} className="text-amber-500 mt-0.5 flex-shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-gray-700 dark:text-gray-200 line-clamp-2">
                    {r.comments[0]?.text ?? 'No description'}
                  </p>
                  <div className="flex items-center gap-2 mt-0.5 text-[0.625rem] text-gray-400 dark:text-gray-500">
                    {r.frame_number !== null && (
                      <span>
                        {frameNaming().Word} {frameNaming().show(r.frame_number)}
                      </span>
                    )}
                    <span>{r.created_by_name || 'Unknown'}</span>
                    <span>
                      {r.comments.length} comment{r.comments.length !== 1 ? 's' : ''}
                    </span>
                  </div>
                </div>
              </button>

              {/* Expanded detail */}
              {expandedId === r.id && (
                <div className="px-3 pb-2 space-y-2">
                  {/* Comments */}
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {r.comments.map((c) => (
                      <div key={c.id} className="bg-gray-50 dark:bg-gray-900 rounded px-2 py-1.5">
                        <div className="flex items-center gap-1.5 text-[0.625rem] text-gray-400 dark:text-gray-500">
                          <span className="font-medium text-gray-600 dark:text-gray-300">
                            {c.user_name || 'Unknown'}
                          </span>
                          <span>·</span>
                          <span>{formatDate(c.created_at)}</span>
                        </div>
                        <p className="text-xs text-gray-700 dark:text-gray-200 mt-0.5">{c.text}</p>
                      </div>
                    ))}
                  </div>

                  {/* Add comment */}
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={expandedId === r.id ? commentText : ''}
                      onChange={(e) => setCommentText(e.target.value)}
                      placeholder="Add comment…"
                      aria-label="Add comment"
                      className="flex-1 bg-white dark:bg-gray-950 border border-gray-300 dark:border-slate-600 rounded px-2 py-1 text-xs text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-brand-500"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commentOnce(r.id);
                      }}
                    />
                    <button
                      onClick={() => commentOnce(r.id)}
                      disabled={!commentText.trim() || commentMut.isPending}
                      aria-label="Send comment"
                      className="p-1 rounded text-gray-400 dark:text-gray-500 hover:text-brand-700 dark:hover:text-brand-200 disabled:opacity-30 transition-colors"
                    >
                      <Send size={12} />
                    </button>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-2 pt-1">
                    {(canResolveAny || r.created_by_id === currentUserId) && (
                      <button
                        onClick={() => resolveMut.mutate({ id: r.id, resolved: !r.resolved })}
                        className={`text-[0.6875rem] font-medium px-2 py-0.5 rounded transition-colors ${
                          r.resolved
                            ? 'text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950'
                            : 'text-green-600 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-950'
                        }`}
                      >
                        {r.resolved ? 'Re-open' : 'Resolve'}
                      </button>
                    )}
                    {r.created_by_id === currentUserId && (
                      <button
                        onClick={() => setDeleting(r.id)}
                        className="text-[0.6875rem] text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950 px-2 py-0.5 rounded transition-colors"
                      >
                        <Trash2 size={11} className="inline mr-0.5" />
                        Delete
                      </button>
                    )}
                    {r.frame_number !== null && (
                      <button
                        onClick={() => usePlaybackStore.getState().goToFrame(r.frame_number!)}
                        className="text-[0.6875rem] text-brand-600 dark:text-brand-200 hover:bg-brand-50 dark:hover:bg-brand-900 px-2 py-0.5 rounded transition-colors ml-auto"
                      >
                        Go to {frameNaming().word} {frameNaming().show(r.frame_number)}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) deleteMut.mutate(deleting);
          setDeleting(null);
        }}
        title="Delete this issue?"
        message="This deletes the issue and its comments."
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}
