import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  SlidersHorizontal,
  Trash2,
  Check,
  Loader2,
  Layers,
  Download,
  ScanSearch,
  Upload,
  CircleDot,
  List,
  Pencil,
} from 'lucide-react';
import {
  getDetectorChoice,
  getModelChoice,
  listDetectors,
  listFinetuneModels,
  setFinetuneModelActive,
  deleteFinetuneModel,
  downloadFinetuneModel,
  type DetectorModel,
  type FinetuneModel,
} from '../../api/ai';
import type { Label } from '../../api/labels';
import { fetchWorkspace } from '@/api/workspaces';
import { useToastStore } from '@/stores/toastStore';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import Tabs from '@/components/ui/Tabs';
import { forgetDeletedModel } from '../../hooks/useFinetuneSync';
import { sizeTag, trainingExamples } from '../../lib/finetuneSize';
import {
  NOT_TESTED_TEXT,
  VERDICT_CHIP,
  verdictBadge,
  wasNotTested,
} from '../../lib/finetuneVerdict';
import { frameNaming } from '../../lib/frameNaming';
import { detectorChoiceKey, yoloModelsKey } from '../../lib/yoloTraining';
import { groupModelsByLabel, modelGroupTitle } from '../../lib/modelLabel';
import YoloModelList from '../finetune/YoloModelList';
import UploadModelPanel from '../finetune/UploadModelPanel';
import ModelsInUse from '../finetune/ModelsInUse';
import ModelDescriptionDialog from '../finetune/ModelDescriptionDialog';
import TrainModelPanel from '../finetune/TrainModelPanel';
import TrainingNow from '../finetune/TrainingNow';
import { formatEpochDate } from '@/lib/time';
import { extractErrorMessage } from '@/lib/apiErrors';

/** The windows of the Shapes models: what each label uses, the models, training and upload. */
export type ShapeView = 'in-use' | 'models' | 'train' | 'upload';

interface Props {
  workspaceId: string;
  labels: Label[];
  /** True for an owner, admin or manager, who may train, choose and delete models. */
  canManage: boolean;
  view: ShapeView;
  onView: (view: ShapeView) => void;
}

/**
 * The workspace's models for shapes: the SAM2 models of AI Segment and Track, and the YOLOX
 * detectors of Detect. Which one each label uses, the lists per label, training and upload each
 * have their own window.
 */
export default function ShapeModels({ workspaceId, labels, canManage, view, onView }: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [deleting, setDeleting] = useState<FinetuneModel | null>(null);
  const [describing, setDescribing] = useState<FinetuneModel | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const handleDownload = async (m: FinetuneModel) => {
    setDownloadingId(m.model_id);
    try {
      await downloadFinetuneModel(m.model_id, workspaceId, m.name);
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Failed to download model'), { cause: err });
    } finally {
      setDownloadingId(null);
    }
  };

  const {
    data: models = [],
    isLoading,
    isError: modelsFailed,
    refetch: refetchModels,
  } = useQuery({
    queryKey: ['finetune-models', workspaceId],
    queryFn: () => listFinetuneModels(workspaceId),
    enabled: !!workspaceId,
  });

  const {
    data: choice,
    isLoading: choiceLoading,
    isError: choiceError,
    refetch: refetchChoice,
  } = useQuery({
    queryKey: ['finetune-choice', workspaceId],
    queryFn: () => getModelChoice(workspaceId),
    enabled: !!workspaceId,
  });

  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['finetune-models', workspaceId] }),
      queryClient.invalidateQueries({ queryKey: ['finetune-choice', workspaceId] }),
    ]);

  const {
    data: detectors = [],
    isError: detectorsFailed,
    refetch: refetchDetectors,
  } = useQuery({
    queryKey: yoloModelsKey(workspaceId),
    queryFn: () => listDetectors(workspaceId),
    enabled: !!workspaceId,
  });

  // The size of plain SAM2, a setting of the workspace.
  const { data: workspace, isLoading: workspaceLoading } = useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => fetchWorkspace(workspaceId),
    enabled: !!workspaceId,
  });

  const {
    data: detectorChoice,
    isLoading: detectorChoiceLoading,
    isError: detectorChoiceError,
    refetch: refetchDetectorChoice,
  } = useQuery({
    queryKey: detectorChoiceKey(workspaceId),
    queryFn: () => getDetectorChoice(workspaceId),
    enabled: !!workspaceId,
  });

  const activeMut = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      setFinetuneModelActive(id, workspaceId, active),
    onSuccess: invalidate,
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to update model'), { cause: err }),
  });

  const deleteMut = useMutation({
    mutationFn: ({ id, password }: { id: string; password: string }) =>
      deleteFinetuneModel(id, workspaceId, password),
    onSuccess: (_data, { id }) => {
      // Also remove the model from the cached list the editor uses, and from its pairings, so
      // the editor opened next does not briefly show the deleted model or its label as "tuned".
      queryClient.setQueryData<FinetuneModel[]>(['finetune-models', workspaceId], (old) =>
        old?.filter((m) => m.model_id !== id),
      );
      forgetDeletedModel(id);
      void queryClient.invalidateQueries({ queryKey: ['finetune-choice', workspaceId] });
      setDeleting(null);
      toast('success', 'Model deleted');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to delete model'), { cause: err }),
  });

  const shapeLabels = labels.filter((l) => l.label_type === 'shape');
  // Training and upload stay mounted while another window is open, so a training or an upload
  // under way keeps going. Leaving the page stops an upload, as it always has.
  const managed = canManage ? view : view === 'train' || view === 'upload' ? 'in-use' : view;
  // The window shown when an upload ends, which may be another one by then.
  const shownRef = useRef(managed);
  useEffect(() => {
    shownRef.current = managed;
  }, [managed]);

  // The lists come from the AI service, which can be slow to answer or down. Only the In use
  // and Models windows wait for them: Train and Upload do not need them.
  const loading = isLoading || choiceLoading || detectorChoiceLoading || workspaceLoading;
  // Without the choices, each label would wrongly show plain SAM2 and no detector. A failed
  // refetch keeps the choices already shown.
  const choiceFailed = choiceError && !choice;
  const detectorChoiceFailed = detectorChoiceError && !detectorChoice;
  const failed = modelsFailed || detectorsFailed || choiceFailed || detectorChoiceFailed;

  const labelById = new Map(labels.map((l) => [l.id, l]));
  const labelNames = new Map(labels.map((l) => [l.id, l.name]));
  const groups = groupModelsByLabel(models, labels);

  // Detectors under each label they find (one that finds several is under each), then those
  // that find no label, then those whose labels were all deleted, as the SAM2 models.
  const detectorGroups: { key: string; label: Label | null; items: DetectorModel[] }[] = [
    ...shapeLabels
      .map((l) => ({
        key: l.id,
        label: l,
        items: detectors.filter((d) => d.classes.some((c) => c.label_id === l.id)),
      }))
      .filter((g) => g.items.length > 0),
  ];
  const unlabelled = detectors.filter(
    (d) => !d.classes.some((c) => c.label_id && labelById.has(c.label_id)),
  );
  const noLabel = unlabelled.filter((d) => !d.classes.some((c) => c.label_id));
  const orphans = unlabelled.filter((d) => d.classes.some((c) => c.label_id));
  if (noLabel.length > 0) detectorGroups.push({ key: 'no-label', label: null, items: noLabel });
  if (orphans.length > 0) detectorGroups.push({ key: 'orphans', label: null, items: orphans });

  const failedNotice = (
    <div role="alert" className="page-section px-5 py-6 text-center text-xs text-red-700">
      The models could not be loaded.{' '}
      <button
        type="button"
        className="underline"
        onClick={() => {
          if (modelsFailed) void refetchModels();
          if (detectorsFailed) void refetchDetectors();
          if (choiceFailed) void refetchChoice();
          if (detectorChoiceFailed) void refetchDetectorChoice();
        }}
      >
        Try again
      </button>
    </div>
  );

  return (
    <div className="space-y-4">
      <Tabs
        label="Shape models"
        variant="pills"
        value={managed}
        onChange={onView}
        tabs={[
          { key: 'in-use', label: 'In use', icon: CircleDot },
          {
            key: 'models',
            label: 'Models',
            icon: List,
            count: models.length + detectors.length || undefined,
          },
          ...(canManage
            ? [
                { key: 'train' as const, label: 'Train', icon: Layers },
                { key: 'upload' as const, label: 'Upload', icon: Upload },
              ]
            : []),
        ]}
      />

      {canManage && managed !== 'train' && <TrainingNow workspaceId={workspaceId} />}

      {managed === 'in-use' &&
        !loading &&
        (failed ? (
          failedNotice
        ) : (
          <ModelsInUse
            workspaceId={workspaceId}
            labels={shapeLabels}
            models={models}
            detectors={detectors}
            choice={choice}
            detectorChoice={detectorChoice}
            baseModel={workspace?.default_base_model}
            canManage={canManage}
          />
        ))}

      {managed === 'models' &&
        !loading &&
        (failed ? (
          failedNotice
        ) : (
          <div className="grid gap-4 xl:grid-cols-2">
            <section className="page-section overflow-hidden" aria-label="SAM2 models">
              <div className="page-section-header band">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <SlidersHorizontal size={12} className="text-brand-500" /> AI Segment (SAM2)
                </h3>
                {models.length > 0 && <span className="badge-slate">{models.length}</span>}
              </div>
              {models.length === 0 ? (
                <div className="px-5 py-6 text-center text-xs text-slate-400">
                  No fine-tuned models yet.
                </div>
              ) : (
                groups.map((g) => (
                  <div key={g.key}>
                    <GroupHeader label={g.label} groupKey={g.key} count={g.items.length} />
                    <div className="divide-y divide-slate-50">
                      {g.items.map((m) => (
                        <ModelRow
                          key={m.model_id}
                          m={m}
                          label={g.label}
                          labelNames={labelNames}
                          canManage={canManage}
                          activeMut={activeMut}
                          downloadingId={downloadingId}
                          onDownload={(m) => void handleDownload(m)}
                          onDelete={setDeleting}
                          onDescribe={setDescribing}
                        />
                      ))}
                    </div>
                  </div>
                ))
              )}
            </section>
            <section className="page-section overflow-hidden" aria-label="Detectors">
              <div className="page-section-header band">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <ScanSearch size={12} className="text-brand-500" /> Detect (YOLOX)
                </h3>
                {detectors.length > 0 && <span className="badge-slate">{detectors.length}</span>}
              </div>
              {detectors.length === 0 ? (
                <div className="px-5 py-6 text-center text-xs text-slate-400">
                  No detectors yet.
                </div>
              ) : (
                detectorGroups.map((g) => (
                  <div key={g.key}>
                    <GroupHeader
                      label={g.label}
                      groupKey={g.key}
                      count={g.items.length}
                      detectors
                    />
                    <YoloModelList
                      workspaceId={workspaceId}
                      models={g.items}
                      canManage={canManage}
                      variant="row"
                      labelNames={labelNames}
                    />
                  </div>
                ))
              )}
            </section>
          </div>
        ))}

      {canManage && (
        <div hidden={managed !== 'train'}>
          <TrainModelPanel
            workspaceId={workspaceId}
            shapeLabels={shapeLabels}
            visible={managed === 'train'}
            onTrained={() => void invalidate()}
          />
        </div>
      )}

      {canManage && (
        <div hidden={managed !== 'upload'}>
          {shapeLabels.length === 0 ? (
            <p className="page-section px-5 py-6 text-center text-xs text-slate-500">
              No shape labels yet.
            </p>
          ) : (
            <UploadModelPanel
              workspaceId={workspaceId}
              labels={shapeLabels}
              onDone={(kind) => {
                void (kind === 'sam2'
                  ? invalidate()
                  : queryClient.invalidateQueries({ queryKey: yoloModelsKey(workspaceId) }));
                if (shownRef.current === 'upload') onView('models');
              }}
            />
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={(password) => {
          if (deleting) deleteMut.mutate({ id: deleting.model_id, password });
        }}
        title="Delete fine-tuned model"
        message={`Delete "${deleting?.name}"? This removes the trained checkpoint permanently and cannot be undone.`}
        confirmLabel="Delete"
        danger
        askPassword
        loading={deleteMut.isPending}
      />
      <ModelDescriptionDialog
        workspaceId={workspaceId}
        kind="sam2"
        model={describing}
        onClose={() => setDescribing(null)}
      />
    </div>
  );
}

function GroupHeader({
  label,
  groupKey,
  count,
  detectors = false,
}: {
  label: Label | null;
  groupKey: string;
  count: number;
  detectors?: boolean;
}) {
  return (
    <div className="flex items-center gap-2 border-y border-slate-200 bg-slate-100 px-5 py-2.5">
      {label ? (
        <>
          <span
            className="h-3.5 w-3.5 flex-shrink-0 rounded-full"
            style={{ backgroundColor: label.color }}
          />
          <span className="text-base font-semibold text-slate-800">{label.name}</span>
        </>
      ) : groupKey === 'no-label' ? (
        <span className="text-base font-semibold text-slate-800">
          {detectors ? 'No label' : modelGroupTitle({ key: groupKey, label })}
        </span>
      ) : (
        <span className="text-base font-semibold text-amber-700">
          {modelGroupTitle({ key: groupKey, label })}
        </span>
      )}
      <span className="text-xs text-slate-500">
        {count} {detectors ? 'detector' : 'model'}
        {count !== 1 ? 's' : ''}
      </span>
    </div>
  );
}

function ModelRow({
  m,
  label,
  labelNames,
  canManage,
  activeMut,
  downloadingId,
  onDownload,
  onDelete,
  onDescribe,
}: {
  m: FinetuneModel;
  label: Label | null;
  /** Every label's name, by id, to say which other labels use the model. */
  labelNames: Map<string, string>;
  canManage: boolean;
  activeMut: { mutate: (v: { id: string; active: boolean }) => void; isPending: boolean };
  downloadingId: string | null;
  onDownload: (m: FinetuneModel) => void;
  onDelete: (m: FinetuneModel) => void;
  onDescribe: (m: FinetuneModel) => void;
}) {
  const displayName = label?.name ?? m.label_name ?? 'unknown label';
  // Labels other than its own that chose this model in the table.
  const alsoFor = (m.used_for_labels ?? [])
    .filter((id) => id !== m.label_id)
    .map((id) => labelNames.get(id))
    .filter((n): n is string => !!n);
  const inUse = !!m.active || !!m.used_for_all || alsoFor.length > 0;
  const trainedOn = m.samples ?? [];
  const verdict = verdictBadge(m.evaluation);
  const notTested = wasNotTested(m);
  const [confirmPair, setConfirmPair] = useState(false);
  const date = m.created_at ? formatEpochDate(m.created_at) : null;

  // Pairing a model that did not beat base SAM2, or that was never tested, asks for
  // confirmation first; otherwise pairing and unpairing happen immediately. (Unpairing is
  // always immediate.)
  const togglePair = () => {
    if (!m.active && (verdict.needsConfirm || notTested)) {
      setConfirmPair(true);
      return;
    }
    activeMut.mutate({ id: m.model_id, active: !m.active });
  };

  return (
    // On a phone the buttons go on a line of their own, so the name keeps its width.
    <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1 px-5 py-2.5 hover:bg-slate-50/50 transition-colors group">
      <SlidersHorizontal size={14} className={inUse ? 'text-brand-500' : 'text-slate-300'} />
      <div className="flex-1 min-w-0">
        {/* The chips go under a name too long to leave them room. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="max-w-full text-sm font-medium text-slate-900 truncate" title={m.name}>
            {m.name}
          </span>
          {m.active && (
            <span className="text-[0.625rem] font-semibold text-brand-700 bg-brand-100 rounded px-1.5 py-0.5">
              Active
            </span>
          )}
          {m.used_for_all && (
            <span className="text-[0.625rem] font-semibold text-brand-700 bg-brand-100 rounded px-1.5 py-0.5 whitespace-nowrap">
              All labels
            </span>
          )}
          {verdict.tone !== 'none' && (
            <span
              className={`text-[0.625rem] font-semibold rounded px-1.5 py-0.5 whitespace-nowrap ${VERDICT_CHIP[verdict.tone]}`}
              title={verdict.detail}
            >
              {verdict.label}
            </span>
          )}
        </div>
        {m.description && (
          <div
            className="text-xs text-slate-600 mt-0.5 line-clamp-2 [overflow-wrap:anywhere]"
            title={m.description}
          >
            {m.description}
          </div>
        )}
        <div className="text-xs text-slate-400 mt-0.5 truncate">
          {sizeTag(m.model_size)}
          {m.uploaded
            ? `uploaded${m.source_file ? ` from ${m.source_file}` : ''}`
            : `IoU ${m.best_iou?.toFixed(3) ?? '–'} · ${trainingExamples(m)}`}
          {m.created_by && <> · by {m.created_by}</>}
          {date && <> · {date}</>}
        </div>
        {verdict.tone !== 'none' && (
          <div
            className={`text-xs mt-0.5 truncate ${
              verdict.tone === 'good' ? 'text-emerald-600' : 'text-amber-600'
            }`}
            title={verdict.detail}
          >
            {verdict.tooFew ? verdict.detail : `vs base SAM2, ${verdict.detail}`}
          </div>
        )}
        {trainedOn.length > 0 && (
          <div className="text-xs text-slate-400 truncate" title={trainedOn.join('\n')}>
            trained on{' '}
            {trainedOn.length <= 2
              ? trainedOn.join(', ')
              : `${trainedOn.slice(0, 2).join(', ')} + ${trainedOn.length - 2} more`}
          </div>
        )}
        {alsoFor.length > 0 && (
          <div className="text-xs text-brand-700 truncate" title={alsoFor.join('\n')}>
            used for {alsoFor.join(', ')}
          </div>
        )}
        {!label && m.label_name && (
          <div className="text-xs text-amber-600 truncate">
            trained on “{m.label_name}” (no matching label)
          </div>
        )}
      </div>
      {(canManage || (!!m.label_id && m.active)) && (
        <div
          className={`flex shrink-0 items-center gap-3 ${canManage ? 'max-sm:w-full max-sm:justify-end' : ''}`}
        >
          {!m.label_id ? null : canManage ? (
            <button
              onClick={togglePair}
              disabled={activeMut.isPending || (!label && !m.active)}
              className={`shrink-0 flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                m.active
                  ? 'bg-brand-600 text-white hover:bg-brand-700'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
              title={
                !label && !m.active
                  ? `Can't pair: trained on label “${m.label_name}”, which no longer exists.`
                  : m.active
                    ? `Stop using for ${displayName} in this workspace`
                    : `Pair with ${displayName} for this workspace`
              }
            >
              {m.active ? (
                <>
                  <Check size={12} /> Paired
                </>
              ) : (
                'Pair'
              )}
            </button>
          ) : (
            m.active && (
              <span className="shrink-0 inline-flex items-center gap-1 rounded-md bg-brand-600 px-2.5 py-1 text-xs font-medium text-white">
                <Check size={12} /> Paired
              </span>
            )
          )}
          {canManage && (
            <button
              onClick={() => onDescribe(m)}
              className="shrink-0 p-1.5 text-slate-300 hover:text-brand-600 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
              title="Edit description"
              aria-label={`Edit the description of ${m.name}`}
            >
              <Pencil size={13} />
            </button>
          )}
          {canManage && (
            <button
              onClick={() => onDownload(m)}
              disabled={downloadingId === m.model_id}
              className="shrink-0 p-1.5 text-slate-300 hover:text-brand-600 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 disabled:opacity-100"
              title="Download the model: a ZIP with its checkpoint and training report"
              aria-label={`Download ${m.name}`}
            >
              {downloadingId === m.model_id ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Download size={13} />
              )}
            </button>
          )}
          {canManage && (
            <button
              onClick={() => onDelete(m)}
              className="shrink-0 p-1.5 text-slate-300 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
              title="Delete model"
              aria-label="Delete model"
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmPair}
        onClose={() => setConfirmPair(false)}
        onConfirm={() => {
          setConfirmPair(false);
          activeMut.mutate({ id: m.model_id, active: true });
        }}
        title={
          notTested
            ? 'Pair a model that was not tested?'
            : verdict.tooFew
              ? 'Pair a model tested on too little?'
              : "Pair a model that didn't beat base SAM2?"
        }
        message={`${
          notTested
            ? NOT_TESTED_TEXT
            : verdict.tooFew
              ? `${verdict.detail}.`
              : `On the ${frameNaming().words} kept aside, this model did not beat base SAM2 (${verdict.detail}).`
        } Pairing it means AI Segment and propagation will use it for ${displayName} across this workspace. Pair anyway?`}
        confirmLabel="Pair anyway"
      />
    </div>
  );
}
