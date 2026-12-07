import { Film, Scan } from 'lucide-react';
import type { WorkspaceKind } from '@/types';

/**
 * What a workspace is for: video or CT scans. Each workspace is one
 * or the other, set when it is created, and its kind is shown wherever the
 * workspace appears (the sidebar, its card, its page), so nobody has to guess.
 */
export const KIND_NAMES: Record<WorkspaceKind, string> = {
  video: 'Video',
  ct: 'CT scans',
};

/** The same within a sentence ("a CT scans workspace"). */
export const KIND_WORDS: Record<WorkspaceKind, string> = {
  video: 'video',
  ct: 'CT scans',
};

export const KIND_ICONS = { video: Film, ct: Scan } as const;

/** A workspace made before kinds existed is a video one. */
export function kindOf(w: { kind?: WorkspaceKind | null }): WorkspaceKind {
  return w.kind ?? 'video';
}
