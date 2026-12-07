import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchWorkspace, updateWorkspace } from '@/api/workspaces';
import type { Workspace } from '@/types';
import { RULE_NAME, ruleExplained, type OverlapRule } from '@/api/finalSet';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';

/** The workspace setting for how review builds each sample's final set. A sample can
 *  override it in the editor's Final tab. Shown to managers only. */
export default function WorkspaceReviewSetting({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const { data: workspace } = useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => fetchWorkspace(workspaceId),
  });

  const save = useMutation({
    mutationFn: (rule: OverlapRule) => updateWorkspace(workspaceId, { overlap_rule: rule }),
    // Saves run one at a time, in order. Arrow keys on the select change the rule one step at
    // a time, and the last value chosen must be the one that ends up saved.
    scope: { id: `workspace-rule-${workspaceId}` },
    onMutate: (rule) => {
      const prev = queryClient.getQueryData<Workspace>(['workspace', workspaceId]);
      if (prev)
        queryClient.setQueryData(['workspace', workspaceId], { ...prev, overlap_rule: rule });
      return { prev };
    },
    onSuccess: (ws) => {
      queryClient.setQueryData(['workspace', workspaceId], ws);
      // The editor's Final tab shows which rule applies and whether a final set built under
      // another rule is out of date.
      void queryClient.invalidateQueries({ queryKey: ['final-set'] });
      toast('success', 'Saved. Final sets built from now on use this rule.');
    },
    onError: (err, _rule, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['workspace', workspaceId], ctx.prev);
      toast('error', extractErrorMessage(err, 'The rule was not saved'), { cause: err });
    },
  });

  if (!workspace) return null;
  const rule = workspace.overlap_rule;
  return (
    <div className="page-section px-4 py-3 space-y-3">
      <p className="text-sm font-medium text-slate-800">
        Annotators' annotations are combined into a final set through the following rule:
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <select
          className="input w-auto text-sm"
          value={rule}
          onChange={(e) => save.mutate(e.target.value as OverlapRule)}
          aria-label="How the final set is built"
        >
          {(Object.keys(RULE_NAME) as OverlapRule[]).map((r) => (
            <option key={r} value={r}>
              {RULE_NAME[r]}
            </option>
          ))}
        </select>
        <p className="text-xs text-slate-500 flex-1 min-w-[16rem]">
          {ruleExplained(rule, workspace.kind === 'ct')}
        </p>
      </div>
    </div>
  );
}
