import { useEffect } from 'react';
import type { Workspace } from '@/types';
import { setAiBaseModel, setAiWorkspaceId } from '@/api/ai';
import { useFinetuneSync } from '@/hooks/useFinetuneSync';
import { useEditorUIStore } from '@/stores/editor';

/**
 * Keeps the editor's per-workspace state in line with the workspace of the
 * open sample.
 */
export function useWorkspaceSync(
  workspaceId: string | undefined,
  workspace: Workspace | undefined,
) {
  // Loads the workspace's pairings of labels with fine-tuned models, so AI
  // Segment uses each label's paired model (set on the Labels page or in the
  // Fine-tune panel).
  useFinetuneSync(workspaceId);

  // Entering another workspace clears the user's selections from the previous
  // one (the active label, the tool W restores, the mode). Labels belong to one
  // workspace, so a shape drawn with another workspace's label cannot be saved,
  // and a mode whose labels this workspace lacks would show a sample with
  // annotations as blank.
  useEffect(() => {
    if (workspaceId) useEditorUIStore.getState().enterWorkspace(workspaceId);
  }, [workspaceId]);

  // The AI client's base model follows the workspace setting, so AI Segment
  // and Propagate use it even if the Fine-tune view was never opened. The
  // workspace id is set too, because the server allows a fine-tuned model to
  // be used only from the workspace that owns it.
  useEffect(() => {
    if (!workspace) return;
    setAiBaseModel(workspace.default_base_model);
    setAiWorkspaceId(workspace.id);
  }, [workspace]);
}
