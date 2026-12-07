import { create } from 'zustand';
import type { WorkspaceKind } from '../types';

/**
 * The kind of the workspace open in the app, set by AppShell from the URL.
 *
 * A workspace's own pages where no dataset is open, such as Labels and Models,
 * use it to choose their wording (for example "slices" for a CT workspace).
 * Null outside a workspace.
 */
export const useWorkspaceKindStore = create<{
  kind: WorkspaceKind | null;
  setKind: (kind: WorkspaceKind | null) => void;
}>((set) => ({
  kind: null,
  setKind: (kind) => set({ kind }),
}));
