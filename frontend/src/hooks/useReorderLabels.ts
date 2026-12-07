import { useMutation, useQueryClient } from '@tanstack/react-query';
import { reorderLabels, type Label } from '../api/labels';
import { useToastStore } from '../stores/toastStore';

/**
 * Save a new label order for a workspace. The order is applied to the cached
 * list at once so a drag feels instant, and rolled back (with a toast) when the
 * server refuses it. Shared by the editor's label list and the workspace's
 * Labels page, which show the same order.
 */
export function useReorderLabels(workspaceId: string) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  return useMutation({
    mutationFn: (labelIds: string[]) => reorderLabels(workspaceId, labelIds),
    onMutate: async (labelIds) => {
      await queryClient.cancelQueries({ queryKey: ['labels', workspaceId] });
      const prev = queryClient.getQueryData<Label[]>(['labels', workspaceId]);
      if (prev) {
        const byId = new Map(prev.map((l) => [l.id, l]));
        const next = labelIds.map((id) => byId.get(id)).filter((l): l is Label => l != null);
        queryClient.setQueryData(['labels', workspaceId], next);
      }
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['labels', workspaceId], ctx.prev);
      toast('error', 'Failed to reorder labels');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['labels', workspaceId] }),
  });
}

/**
 * The full label order after dropping `draggedId` where `targetId` sits, or
 * null when the drop changes nothing (dropped on itself, or an id is unknown).
 */
export function moveLabel(allIds: string[], draggedId: string, targetId: string): string[] | null {
  if (draggedId === targetId) return null;
  const fromIdx = allIds.indexOf(draggedId);
  const toIdx = allIds.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1) return null;
  const reordered = [...allIds];
  reordered.splice(fromIdx, 1);
  reordered.splice(toIdx, 0, draggedId);
  return reordered;
}
