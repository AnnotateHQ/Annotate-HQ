import { useId, useState, type DragEvent } from 'react';
import { useParams, Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  Pencil,
  Trash2,
  GripVertical,
  Tag,
  ArrowLeft,
  BookOpen,
  Shapes,
  Type,
  Flag,
  Layers,
} from 'lucide-react';
import {
  fetchLabels,
  fetchLabelUsage,
  createLabel,
  updateLabel,
  deleteLabel,
  type Label,
  type LabelCreate,
} from '../../api/labels';
import { useReorderLabels, moveLabel } from '@/hooks/useReorderLabels';
import { fetchOrganizations } from '@/api/organizations';
import { isManagerRole } from '@/lib/roles';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import Modal from '@/components/ui/Modal';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import Tabs from '@/components/ui/Tabs';
import { useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import { isBlankName } from '@/lib/names';
import WorkspaceReviewSetting from '@/components/dashboard/WorkspaceReviewSetting';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { nextLabelColor } from '@/lib/labelPalette';
import { eventWords } from '@/lib/eventWords';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { formatNumber } from '@/lib/formatNumber';

const PRESET_COLORS = [
  // Row 1: warm
  '#ef4444',
  '#f97316',
  '#f59e0b',
  '#eab308',
  '#ca8a04',
  // Row 2: green
  '#84cc16',
  '#22c55e',
  '#10b981',
  '#14b8a6',
  '#06b6d4',
  // Row 3: blue
  '#0ea5e9',
  '#3b82f6',
  '#6366f1',
  '#8b5cf6',
  '#a855f7',
  // Row 4: pink and neutral
  '#d946ef',
  '#ec4899',
  '#f43f5e',
  '#e11d48',
  '#be123c',
  // Row 5: earth and muted
  '#78716c',
  '#64748b',
  '#475569',
  '#854d0e',
  '#92400e',
  // Row 6: dark and deep
  '#166534',
  '#1e40af',
  '#4c1d95',
  '#831843',
  '#1c1917',
];

type Section = Label['label_type'] | 'ontology' | 'final';
const SECTIONS: Section[] = ['shape', 'event', 'text', 'ontology', 'final'];

export default function LabelsPage() {
  const { orgSlug, workspaceId, section } = useParams<{
    orgSlug: string;
    workspaceId: string;
    section?: string;
  }>();
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const navigate = useNavigate();
  const base = `/org/${orgSlug}/ws/${workspaceId}/labels`;
  // Each kind of label has its own tab, in the address, so a link opens it.
  const current: Section = SECTIONS.includes(section as Section) ? (section as Section) : 'shape';
  const goTo = (s: Section) => void navigate(`${base}/${s}`, { replace: true });
  // The models had a tab here before they had their own page: old links still open them.
  const [searchParams] = useSearchParams();
  const oldTab = searchParams.get('tab');
  const [showForm, setShowForm] = useState(false);
  // The label as it was when the edit form opened: what the person changed is
  // measured against it, and only that is sent.
  const [editing, setEditing] = useState<Label | null>(null);
  const [name, setName] = useState('');
  const [color, setColor] = useState(PRESET_COLORS[0] ?? '#ef4444');
  const [labelType, setLabelType] = useState<Label['label_type']>('shape');
  const [description, setDescription] = useState('');
  const formId = useId();
  const [deletingLabel, setDeletingLabel] = useState<Label | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  // Checks that the workspace in the address exists, is open to this person,
  // and belongs to the organization in the address.
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  // Events in a video workspace, slice marks in a CT scans one.
  const words = eventWords(route.workspace?.kind === 'ct');

  const { data: labels = [], isLoading } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId!),
    enabled: !!workspaceId,
  });

  // Where the label being deleted is used, fetched fresh each time the dialog
  // opens. The answer decides whether a delete is offered at all.
  const usageQuery = useQuery({
    queryKey: ['label-usage', deletingLabel?.id],
    queryFn: () => fetchLabelUsage(deletingLabel!.id),
    enabled: !!deletingLabel,
    staleTime: 0,
    gcTime: 0,
  });
  const usage = usageQuery.data;

  const reorderMut = useReorderLabels(workspaceId ?? '');

  // Only owner/admin/manager (or superuser) may edit labels.
  const isSuperuser = useAuthStore((s) => !!s.user?.is_superuser);
  const { data: orgs = [] } = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
  });
  const canManage = isSuperuser || isManagerRole(orgs.find((o) => o.slug === orgSlug)?.my_role);

  const createMut = useMutation({
    mutationFn: createLabel,
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['labels', workspaceId] });
      resetForm();
      toast('success', 'Label created');
      // A label of another kind than the tab shown appears in its own tab.
      if (created?.label_type && created.label_type !== current) goTo(created.label_type);
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to create label'), { cause: err }),
  });
  const createOnce = useMutateOnce(createMut);

  const updateMut = useMutation({
    mutationFn: ({ id, ...payload }: { id: string } & Partial<LabelCreate>) =>
      updateLabel(id, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['labels', workspaceId] });
      // Insights and final sets name labels too.
      void queryClient.invalidateQueries({ queryKey: ['insights', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['final-set'] });
      resetForm();
      toast('success', 'Label updated');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to update label'), { cause: err }),
  });

  const deleteMut = useMutation({
    mutationFn: deleteLabel,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['labels', workspaceId] });
      setDeletingLabel(null);
      toast('success', 'Label deleted');
    },
    onError: (err) => {
      toast('error', extractErrorMessage(err, 'Failed to delete label'), { cause: err });
      // Someone may have used the label since the dialog checked. Check
      // again, so the dialog shows where it is used.
      void queryClient.invalidateQueries({ queryKey: ['label-usage', deletingLabel?.id] });
    },
  });

  // Drag a row onto another row of the same list to move it there. The order
  // is the workspace's: it sets the 1-9 keys for event labels and the picker
  // order for shape labels, in the editor as well as here.
  const dragProps = (label: Label) =>
    // Free text stays first among the text labels, as its key is 1.
    canManage && !label.free_text
      ? {
          draggable: true,
          isDragging: draggingId === label.id,
          onDragStart: (e: DragEvent) => {
            setDraggingId(label.id);
            // Firefox won't start a drag unless dataTransfer is set.
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', label.id);
          },
          onDragOver: (e: DragEvent) => {
            const dragged = labels.find((l) => l.id === draggingId);
            // Only within one list: a shape label dropped among event labels
            // would not become an event label, it would just shuffle numbers.
            if (!dragged || dragged.label_type !== label.label_type) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          },
          // On the drop itself, not the end of the drag: a drag let go
          // outside the list, or cancelled with Escape, moves nothing.
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            if (!draggingId) return;
            const reordered = moveLabel(
              labels.map((l) => l.id),
              draggingId,
              label.id,
            );
            if (reordered) reorderMut.mutate(reordered);
          },
          onDragEnd: () => setDraggingId(null),
        }
      : { draggable: false, isDragging: false };

  const resetForm = () => {
    setShowForm(false);
    setEditing(null);
    setName('');
    setColor(PRESET_COLORS[0] ?? '#ef4444');
    setLabelType('shape');
    setDescription('');
  };

  const startEdit = (label: Label) => {
    setEditing(label);
    setName(label.name);
    setColor(label.color);
    setLabelType(label.label_type);
    setDescription(label.description || '');
    setShowForm(true);
  };

  const handleSubmit = () => {
    if (isBlankName(name)) return;
    if (editing) {
      // Send only the fields this person changed. The form has a copy taken
      // when it opened, and sending all of it would put back whatever a
      // colleague changed since then (a description edit would silently undo
      // their rename, for example).
      const changes: Partial<LabelCreate> = {};
      if (name !== editing.name) changes.name = name.trim();
      if (color !== editing.color) changes.color = color;
      if (labelType !== editing.label_type) changes.label_type = labelType;
      if (description !== (editing.description ?? '')) changes.description = description;
      if (Object.keys(changes).length === 0) resetForm();
      else updateMut.mutate({ id: editing.id, ...changes });
    } else {
      createOnce({
        workspace_id: workspaceId!,
        name: name.trim(),
        color,
        label_type: labelType,
        description: description || undefined,
      });
    }
  };

  const isBusy = createMut.isPending || updateMut.isPending;
  const shapeLabels = labels.filter((l) => l.label_type === 'shape');
  const eventLabels = labels.filter((l) => l.label_type === 'event');
  const textLabels = labels.filter((l) => l.label_type === 'text');
  const kinds: { type: Label['label_type']; title: string; list: Label[] }[] = [
    { type: 'shape', title: 'Shape Labels', list: shapeLabels },
    { type: 'event', title: words.labels, list: eventLabels },
    { type: 'text', title: 'Text Labels', list: textLabels },
  ];
  const shown = kinds.find((k) => k.type === current);

  if (oldTab === 'models' || oldTab === 'export')
    return (
      <Navigate
        to={`/org/${orgSlug}/ws/${workspaceId}/models/${oldTab === 'export' ? 'export' : 'shapes'}`}
        replace
      />
    );
  if (route.redirectTo) return <Navigate to={route.redirectTo} replace />;
  if (route.problem)
    return (
      <ResourceProblem
        kind={route.problem.kind}
        error={route.problem.error}
        onRetry={route.problem.retry}
        back={
          route.problem.kind === 'workspace' && route.org
            ? { to: `/org/${orgSlug}`, label: `Back to ${route.org.name}` }
            : undefined
        }
      />
    );
  if (!route.ready) return <PageLoader />;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <Link
        to={`/org/${orgSlug}/ws/${workspaceId}`}
        className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-slate-600 transition-colors"
      >
        <ArrowLeft size={12} /> Datasets
      </Link>

      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-purple-50">
            <Tag size={16} className="text-purple-600" />
          </div>
          <h2 className="section-heading text-base">Labels</h2>
        </div>
        {canManage && shown && (
          <button
            onClick={() => {
              resetForm();
              // Start with the next colour the workspace does not use yet,
              // rather than red each time, so new labels are easy to tell apart.
              setColor(nextLabelColor(labels.map((l) => l.color)));
              setLabelType(shown.type);
              setShowForm(true);
            }}
            className="btn-primary gap-1.5"
          >
            <Plus size={14} /> New label
          </button>
        )}
      </div>

      <Tabs
        label="Kinds of labels"
        value={current}
        onChange={goTo}
        tabs={[
          { key: 'shape', label: 'Shape', icon: Shapes, count: shapeLabels.length || undefined },
          { key: 'event', label: words.label, icon: Flag, count: eventLabels.length || undefined },
          { key: 'text', label: 'Text', icon: Type, count: textLabels.length || undefined },
          { key: 'ontology', label: 'Ontology', icon: BookOpen },
          // How review builds each sample's final set: a workspace setting, for managers.
          ...(canManage
            ? [{ key: 'final' as const, label: 'Final set at review', icon: Layers }]
            : []),
        ]}
      />

      {shown &&
        (isLoading ? (
          <p className="text-sm text-slate-400">Loading labels…</p>
        ) : (
          <div className="page-section overflow-hidden">
            <div className="page-section-header band">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                {shown.title}
              </h3>
              {shown.list.length > 0 && <span className="badge-slate">{shown.list.length}</span>}
            </div>
            {shown.list.length === 0 ? (
              <p className="px-5 py-8 text-center text-xs text-slate-500">
                {canManage
                  ? `No ${shown.title.toLowerCase()} yet.`
                  : `No ${shown.title.toLowerCase()} yet. Labels appear here once an owner, admin or manager creates them.`}
              </p>
            ) : (
              <div className="divide-y divide-slate-50">
                {shown.list.map((label) => (
                  <LabelRow
                    key={label.id}
                    label={label}
                    canManage={canManage}
                    onEdit={startEdit}
                    onDelete={setDeletingLabel}
                    {...dragProps(label)}
                  />
                ))}
              </div>
            )}
          </div>
        ))}

      {/* Every label with its description. */}
      {current === 'ontology' && (
        <>
          {isLoading ? (
            <p className="text-sm text-slate-400">Loading labels…</p>
          ) : labels.length === 0 ? (
            <div className="page-section px-5 py-8 text-center text-xs text-slate-500">
              No labels yet.
            </div>
          ) : (
            <div className="page-section overflow-hidden">
              {kinds
                .filter((k) => k.list.length > 0)
                .map((k) => (
                  <div key={k.type}>
                    <div className="flex items-center gap-2 border-y border-slate-100 band px-5 py-2 first:border-t-0">
                      <span className="text-sm font-semibold text-slate-800">{k.title}</span>
                      <span className="text-xs text-slate-500">{k.list.length}</span>
                    </div>
                    <dl className="divide-y divide-slate-200">
                      {k.list.map((l) => (
                        <div
                          key={l.id}
                          className="flex flex-col gap-0.5 px-5 py-2.5 sm:flex-row sm:gap-4"
                        >
                          <dt className="flex min-w-0 items-center gap-2 text-sm font-medium text-slate-900 sm:w-48 sm:shrink-0">
                            <span
                              className="h-3 w-3 flex-shrink-0 rounded-full"
                              style={{ backgroundColor: l.color }}
                            />
                            <span className="[overflow-wrap:anywhere]">{l.name}</span>
                          </dt>
                          <dd
                            className={`min-w-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere] ${
                              l.description?.trim() ? 'text-slate-600' : 'italic text-slate-400'
                            }`}
                          >
                            {l.description?.trim() || 'No description'}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ))}
            </div>
          )}
        </>
      )}

      {current === 'final' && canManage && workspaceId && (
        <WorkspaceReviewSetting workspaceId={workspaceId} />
      )}

      {/* Create/Edit Modal */}
      <Modal
        open={showForm}
        onClose={resetForm}
        title={editing ? 'Edit Label' : 'New Label'}
        width="max-w-sm"
        onSubmit={() => !isBusy && !isBlankName(name) && handleSubmit()}
        footer={
          <>
            <button className="btn-secondary" onClick={resetForm}>
              Cancel
            </button>
            <button
              className="btn-primary"
              disabled={isBusy || isBlankName(name)}
              onClick={handleSubmit}
            >
              {isBusy ? 'Saving…' : editing ? 'Update' : 'Create'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex gap-3">
            <div className="flex-1 field-stack">
              <label className="field-label" htmlFor={`${formId}-name`}>
                Name
              </label>
              <input
                id={`${formId}-name`}
                value={name}
                maxLength={MAX_LENGTH.labelName}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Artery, Instrument Tip"
                className="input"
                autoFocus
              />
            </div>
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-type`}>
                Type
              </label>
              <select
                id={`${formId}-type`}
                value={labelType}
                onChange={(e) => setLabelType(e.target.value as Label['label_type'])}
                // Free text is for writing on frames, whatever it is called.
                disabled={!!editing?.free_text}
                className="input"
              >
                <option value="shape">Shape</option>
                {/* Marks a stretch of frames: events on a video, slice
                    marks on a CT scan. */}
                <option value="event">{words.label}</option>
                <option value="text">Text</option>
              </select>
            </div>
          </div>

          <div className="field-stack">
            <label className="field-label">Color</label>
            <div className="flex items-center gap-1.5 flex-wrap">
              {PRESET_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  aria-label={`Color ${c}`}
                  className={`w-6 h-6 rounded-md border-2 transition-all ${
                    color === c
                      ? 'border-slate-900 scale-110 shadow-sm'
                      : 'border-transparent hover:scale-105'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          </div>

          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-description`}>
              Description (optional)
            </label>
            <input
              id={`${formId}-description`}
              value={description}
              maxLength={MAX_LENGTH.labelDescription}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Brief description of this label"
              className="input"
            />
          </div>
        </div>
      </Modal>

      {/* Delete: offered only for a label nothing uses. */}
      {deletingLabel && usage && usage.annotation_count > 0 ? (
        <Modal
          open
          onClose={() => setDeletingLabel(null)}
          title="Label in use"
          width="max-w-md"
          footer={
            <button className="btn-secondary" onClick={() => setDeletingLabel(null)}>
              Close
            </button>
          }
        >
          <div className="space-y-3 text-sm text-slate-600">
            <p>
              The label <strong>{deletingLabel.name}</strong> cannot be deleted: it is used by{' '}
              {formatNumber(usage.annotation_count)} annotation
              {usage.annotation_count === 1 ? '' : 's'} in {formatNumber(usage.sample_count)} sample
              {usage.sample_count === 1 ? '' : 's'}.
            </p>
            <ul className="space-y-1 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
              {usage.samples.map((s) => (
                <li key={s.sample_id} className="flex justify-between gap-3">
                  <span className="truncate">
                    {s.sample_name} <span className="text-slate-400">({s.dataset_name})</span>
                  </span>
                  <span className="shrink-0 text-slate-500">
                    {formatNumber(s.annotation_count)} annotation
                    {s.annotation_count === 1 ? '' : 's'}
                  </span>
                </li>
              ))}
              {usage.sample_count > usage.samples.length && (
                <li className="text-slate-400">
                  and {formatNumber(usage.sample_count - usage.samples.length)} more sample
                  {usage.sample_count - usage.samples.length === 1 ? '' : 's'}
                </li>
              )}
            </ul>
            <p>
              Delete those annotations in their samples first. To change the label&apos;s name or
              colour, edit it instead: the annotations follow.
            </p>
          </div>
        </Modal>
      ) : (
        <ConfirmDialog
          open={!!deletingLabel}
          onClose={() => setDeletingLabel(null)}
          onConfirm={() => {
            if (deletingLabel) deleteMut.mutate(deletingLabel.id);
          }}
          title="Delete Label"
          message={
            usage
              ? `Delete label "${deletingLabel?.name}"? This label is not used in any sample, so deleting it won't affect any annotation.`
              : usageQuery.isError
                ? `Delete label "${deletingLabel?.name}"? Whether it is used could not be checked. If any annotation uses it, the delete is refused and nothing is lost.`
                : 'Checking whether this label is used…'
          }
          confirmLabel="Delete"
          danger
          // Wait for the answer: the button must not offer a delete the
          // message has not yet explained. Cancel stays available.
          confirmDisabled={usageQuery.isFetching}
          loading={deleteMut.isPending}
        />
      )}
    </div>
  );
}

function LabelRow({
  label,
  canManage,
  onEdit,
  onDelete,
  draggable,
  isDragging,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  label: Label;
  canManage: boolean;
  onEdit: (l: Label) => void;
  onDelete: (l: Label) => void;
  draggable: boolean;
  isDragging: boolean;
  onDragStart?: (e: DragEvent) => void;
  onDragOver?: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;
  onDragEnd?: () => void;
}) {
  return (
    <div
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={`flex items-center gap-3 px-5 py-2.5 transition-colors group ${
        isDragging ? 'opacity-50 bg-slate-100' : 'hover:bg-slate-50/50'
      }`}
    >
      {canManage && draggable && (
        <GripVertical
          size={13}
          className="text-slate-300 cursor-grab active:cursor-grabbing flex-shrink-0"
          aria-label="Drag to reorder"
        />
      )}
      <span
        className="w-4 h-4 rounded-full flex-shrink-0 border border-white shadow-sm"
        style={{ backgroundColor: label.color }}
      />
      <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
        <span className="text-sm font-medium text-slate-900">{label.name}</span>
        {label.description && (
          <span className="text-xs text-slate-400 ml-2">{label.description}</span>
        )}
      </div>
      {canManage && (
        // Shown on hover and whenever one of the buttons has keyboard focus,
        // so a keyboard user never tabs onto buttons they cannot see. On touch
        // screens, which have no hover, they are always shown.
        <div className="flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
          <button
            onClick={() => onEdit(label)}
            className="p-1.5 text-slate-300 hover:text-brand-600 transition-colors"
            title="Edit"
            aria-label="Edit"
          >
            <Pencil size={13} />
          </button>
          {/* Free text is always there: it can be renamed, not deleted. */}
          {!label.free_text && (
            <button
              onClick={() => onDelete(label)}
              className="p-1.5 text-slate-300 hover:text-red-500 transition-colors"
              title="Delete"
              aria-label="Delete"
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
