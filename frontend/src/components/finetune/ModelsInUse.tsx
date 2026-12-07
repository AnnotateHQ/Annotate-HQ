import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ScanSearch, SlidersHorizontal } from 'lucide-react';
import {
  BASE_SIZES,
  setDetectorChoice,
  setModelChoice,
  type BaseSize,
  type DetectorChoice,
  type DetectorModel,
  type FinetuneModel,
  type ModelChoice,
  type ModelUse,
} from '../../api/ai';
import type { Label } from '../../api/labels';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import Modal from '@/components/ui/Modal';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { formatEpochDate } from '@/lib/time';
import { baseModelName, sizeName, SURGISAM2_DESCRIPTION } from '../../lib/finetuneSize';
import { isGeneralist, modelLabelOf } from '../../lib/modelLabel';
import {
  NOT_TESTED_TEXT,
  VERDICT_CHIP,
  verdictBadge,
  wasNotTested,
  type VerdictBadge,
} from '../../lib/finetuneVerdict';
import { frameNaming } from '../../lib/frameNaming';
import { detectorChoiceKey, YOLO_SIZE_NAME, yoloModelsKey } from '../../lib/yoloTraining';

interface Props {
  workspaceId: string;
  /** The workspace's shape labels. */
  labels: Label[];
  /** The workspace's SAM2 models and detectors. */
  models: FinetuneModel[];
  detectors: DetectorModel[];
  choice: ModelChoice | undefined;
  detectorChoice: DetectorChoice | undefined;
  /** The workspace's size of plain SAM2, for every label on it without a size of its own. */
  baseModel: BaseSize | undefined;
  /** True for a manager, who may change what is used; others see it. */
  canManage: boolean;
  /** Only the SAM2 card (the editor's Fine-tune view), without the detectors'. */
  only?: 'sam2';
}

/** A built-in model, as it is listed among the generalists. */
const plainName = baseModelName;
const PLAIN_DETAIL = 'Base model · Generalist';

/** One choice in a list of models. */
interface Option {
  key: string;
  name: string;
  /** What a manager wrote the model is for. */
  description?: string | null;
  detail?: string;
  verdict?: VerdictBadge;
  current: boolean;
  pick: () => void;
}

/** What a choice list is open for: its title and its options, in groups. */
interface Picker {
  title: string;
  groups: { title?: string; options: Option[] }[];
}

/**
 * The models each label uses: the SAM2 model of AI Segment and Track (one for every label, and
 * a label's own choice in its place), and the detector Detect uses for each label.
 */
export default function ModelsInUse({
  workspaceId,
  labels,
  models,
  detectors,
  choice,
  detectorChoice,
  baseModel,
  canManage,
  only,
}: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [picker, setPicker] = useState<Picker | null>(null);
  // A model that did not beat base SAM2, while using it is being asked.
  const [asking, setAsking] = useState<{ labelId: string | null; model: FinetuneModel } | null>(
    null,
  );

  const failed = (err: unknown) =>
    toast('error', extractErrorMessage(err, 'Failed to update the model'), { cause: err });
  const sam2 = useMutation({
    mutationFn: ({ labelId, use }: { labelId: string | null; use: ModelUse }) =>
      setModelChoice(workspaceId, labelId, use),
    onSuccess: (next, { labelId, use }) => {
      queryClient.setQueryData(['finetune-choice', workspaceId], next);
      void queryClient.invalidateQueries({ queryKey: ['finetune-models', workspaceId] });
      // Plain SAM2 of a size for every label is the workspace's size.
      if (labelId === null && use !== 'same' && use.base) {
        void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
      }
      setPicker(null);
    },
    onError: failed,
  });
  const yolo = useMutation({
    mutationFn: ({ labelId, modelId }: { labelId: string; modelId: string | null }) =>
      setDetectorChoice(workspaceId, labelId, modelId),
    onSuccess: (next) => {
      queryClient.setQueryData(detectorChoiceKey(workspaceId), next);
      void queryClient.invalidateQueries({ queryKey: yoloModelsKey(workspaceId) });
      setPicker(null);
    },
    onError: failed,
  });

  const labelName = new Map(labels.map((l) => [l.id, l.name]));
  const labelOf = modelLabelOf(labels);
  const byId = new Map(models.map((m) => [m.model_id, m]));
  const detectorById = new Map(detectors.map((d) => [d.model_id, d]));
  const all = choice?.all ? byId.get(choice.all) : undefined;
  const workspaceSize: BaseSize = baseModel ?? 'large';
  // The size of plain SAM2 a label on it uses: its own, else the workspace's.
  const plainSizeOf = (labelId: string): BaseSize => choice?.sizes[labelId] ?? workspaceSize;

  // What a model was made for: any label, or the label it was trained on.
  const category = (m: FinetuneModel) =>
    isGeneralist(m)
      ? 'Generalist'
      : `trained on ${labelOf(m)?.name ?? m.label_name ?? 'a deleted label'}`;
  const sam2Detail = (m: FinetuneModel, withCategory = false) =>
    [
      sizeName(m.model_size),
      m.uploaded ? 'uploaded' : `IoU ${m.best_iou?.toFixed(3) ?? '–'}`,
      withCategory ? category(m) : null,
      m.created_at ? formatEpochDate(m.created_at) : null,
    ]
      .filter(Boolean)
      .join(' · ');
  const finds = (d: DetectorModel) =>
    d.classes.flatMap((c) => {
      const name = c.label_id ? labelName.get(c.label_id) : undefined;
      return name ? [name] : [];
    });
  const yoloDetail = (d: DetectorModel) =>
    [
      YOLO_SIZE_NAME[d.model_size] ?? d.model_size,
      d.uploaded ? 'uploaded' : d.map50 != null ? `mAP50 ${d.map50.toFixed(2)}` : 'no test scores',
      `finds ${finds(d).join(', ') || 'no labels'}`,
      d.created_at ? formatEpochDate(d.created_at) : null,
    ]
      .filter(Boolean)
      .join(' · ');

  const chooseSam2 = (labelId: string | null, use: ModelUse) => {
    const model = use !== 'same' && use.model ? byId.get(use.model) : undefined;
    if (model && (verdictBadge(model.evaluation).needsConfirm || wasNotTested(model))) {
      setPicker(null);
      setAsking({ labelId, model });
      return;
    }
    sam2.mutate({ labelId, use });
  };

  const modelOption = (
    labelId: string | null,
    m: FinetuneModel,
    current: boolean,
    withCategory = false,
  ): Option => ({
    key: m.model_id,
    name: m.name,
    description: m.description,
    detail: sam2Detail(m, withCategory),
    verdict: verdictBadge(m.evaluation),
    current,
    pick: () => (current ? setPicker(null) : chooseSam2(labelId, { model: m.model_id })),
  });

  // The choice list for every label (labelId null) or for one label.
  const openSam2 = (label: Label | null) => {
    const labelId = label?.id ?? null;
    const own = label ? label.id in (choice?.labels ?? {}) : true;
    const chosen = label ? (choice?.labels[label.id] ?? null) : (choice?.all ?? null);
    const plainSize = label ? plainSizeOf(label.id) : workspaceSize;
    // Plain SAM2, one option for each size.
    const plain = BASE_SIZES.map((size): Option => {
      const current = own && chosen === null && plainSize === size;
      return {
        key: `plain-${size}`,
        name: plainName(size),
        description: size === 'surgisam2' ? SURGISAM2_DESCRIPTION : null,
        detail: 'Base model',
        current,
        pick: () => (current ? setPicker(null) : chooseSam2(labelId, { model: null, base: size })),
      };
    });
    const same: Option[] = label
      ? [
          {
            key: 'same',
            name: 'Same as all labels',
            detail: all?.name ?? plainName(workspaceSize),
            current: !own,
            pick: () => (!own ? setPicker(null) : chooseSam2(labelId, 'same')),
          },
        ]
      : [];
    const option = (m: FinetuneModel, withCategory = false) =>
      modelOption(labelId, m, own && chosen === m.model_id, withCategory);
    // The generalists (plain SAM2 first), then the models trained on each label (this label's
    // first), then those whose label was deleted.
    const order = label ? [label, ...labels.filter((l) => l.id !== label.id)] : labels;
    const gone = models.filter((m) => !isGeneralist(m) && !labelOf(m));
    const groups: Picker['groups'] = [
      { options: same },
      {
        title: 'Generalist',
        options: [...plain, ...models.filter(isGeneralist).map((m) => option(m))],
      },
      ...order.map((l) => ({
        title: `Trained on ${l.name}`,
        options: models.filter((m) => labelOf(m)?.id === l.id).map((m) => option(m)),
      })),
      {
        title: 'Trained on labels that no longer exist',
        options: gone.map((m) => option(m, true)),
      },
    ];
    setPicker({
      title: label ? `AI Segment model for ${label.name}` : 'AI Segment model for all labels',
      groups: groups.filter((g) => g.options.length > 0),
    });
  };

  const openYolo = (label: Label, finders: DetectorModel[]) => {
    const chosen = detectorChoice?.labels[label.id] ?? null;
    const pickYolo = (modelId: string | null) =>
      modelId === chosen ? setPicker(null) : yolo.mutate({ labelId: label.id, modelId });
    setPicker({
      title: `Detector for ${label.name}`,
      groups: [
        {
          options: [
            { key: 'none', name: 'None', current: chosen === null, pick: () => pickYolo(null) },
          ],
        },
        {
          title: `Finds ${label.name}`,
          options: finders.map((d) => ({
            key: d.model_id,
            name: d.name,
            description: d.description,
            detail: yoloDetail(d),
            current: chosen === d.model_id,
            pick: () => pickYolo(d.model_id),
          })),
        },
      ],
    });
  };

  const change = (what: string, open: () => void) =>
    canManage ? (
      <button
        type="button"
        className="btn-secondary shrink-0 px-2.5 py-1 text-xs"
        aria-label={`Change the ${what}`}
        onClick={open}
      >
        Change
      </button>
    ) : null;

  const asked = asking ? verdictBadge(asking.model.evaluation) : null;
  const askedNotTested = !!asking && wasNotTested(asking.model);
  const target = asking
    ? asking.labelId
      ? (labelName.get(asking.labelId) ?? 'this label')
      : 'all labels'
    : '';

  return (
    <div className={only ? '' : 'grid gap-4 xl:grid-cols-2'}>
      <Card
        icon={<SlidersHorizontal size={12} className="text-brand-500" />}
        title="AI Segment (SAM2)"
        note="Used by AI Segment and Track."
      >
        {labels.length === 0 ? (
          <Empty>No shape labels yet.</Empty>
        ) : (
          <ul className="divide-y divide-slate-200 dark:divide-slate-700">
            <Row
              label={
                <span className="font-medium text-slate-900 dark:text-gray-100">All labels</span>
              }
            >
              <Choice
                name={all?.name ?? plainName(workspaceSize)}
                detail={all ? sam2Detail(all, true) : PLAIN_DETAIL}
                verdict={all ? verdictBadge(all.evaluation) : undefined}
              />
              {change('AI Segment model for all labels', () => openSam2(null))}
            </Row>
            {labels.map((l) => {
              const own = l.id in (choice?.labels ?? {});
              const model = own ? byId.get(choice?.labels[l.id] ?? '') : undefined;
              return (
                <Row key={l.id} label={<LabelName label={l} />}>
                  {!own ? (
                    <Choice
                      name="Same as all labels"
                      detail={all?.name ?? plainName(workspaceSize)}
                      muted
                    />
                  ) : model ? (
                    <Choice
                      name={model.name}
                      detail={sam2Detail(model, labelOf(model)?.id !== l.id)}
                      verdict={verdictBadge(model.evaluation)}
                    />
                  ) : (
                    <Choice name={plainName(plainSizeOf(l.id))} detail={PLAIN_DETAIL} />
                  )}
                  {change(`AI Segment model for ${l.name}`, () => openSam2(l))}
                </Row>
              );
            })}
          </ul>
        )}
      </Card>

      {!only && (
        <Card
          icon={<ScanSearch size={12} className="text-brand-500" />}
          title="Detect (YOLOX)"
          note="Used by Detect."
        >
          {labels.length === 0 ? (
            <Empty>No shape labels yet.</Empty>
          ) : detectors.length === 0 ? (
            <Empty>No detector in this workspace yet.</Empty>
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-slate-700">
              {labels.map((l) => {
                const finders = detectors.filter((d) => d.classes.some((c) => c.label_id === l.id));
                const chosen = detectorById.get(detectorChoice?.labels[l.id] ?? '');
                return (
                  <Row key={l.id} label={<LabelName label={l} />}>
                    {chosen ? (
                      <Choice name={chosen.name} detail={yoloDetail(chosen)} />
                    ) : finders.length === 0 ? (
                      <Choice name={`No detector finds ${l.name}`} muted />
                    ) : (
                      <Choice name="None" muted />
                    )}
                    {finders.length > 0 &&
                      change(`detector for ${l.name}`, () => openYolo(l, finders))}
                  </Row>
                );
              })}
            </ul>
          )}
        </Card>
      )}

      <Modal
        open={picker !== null}
        onClose={() => setPicker(null)}
        title={picker?.title ?? ''}
        width="max-w-md"
        footer={
          <button className="btn-secondary" onClick={() => setPicker(null)}>
            Cancel
          </button>
        }
      >
        <div className="space-y-4">
          {picker?.groups.map((g, i) => (
            <div key={g.title ?? i} role="group" aria-label={g.title}>
              {g.title && (
                <div className="mb-1.5 text-xs font-semibold text-slate-500 dark:text-gray-400">
                  {g.title}
                </div>
              )}
              <div className="space-y-1.5">
                {g.options.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    aria-pressed={o.current}
                    disabled={sam2.isPending || yolo.isPending}
                    onClick={o.pick}
                    className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-60 ${
                      o.current
                        ? 'border-brand-400 bg-brand-50 dark:bg-brand-900'
                        : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-gray-700'
                    }`}
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                        o.current
                          ? 'border-brand-600 bg-brand-600 text-white'
                          : 'border-slate-300 dark:border-slate-500'
                      }`}
                    >
                      {o.current && <Check size={10} strokeWidth={3} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-slate-900 dark:text-gray-100">
                          {o.name}
                        </span>
                        {o.verdict && <VerdictChip verdict={o.verdict} />}
                      </span>
                      {o.description && (
                        <span className="block line-clamp-2 text-xs text-slate-600 dark:text-gray-300 [overflow-wrap:anywhere]">
                          {o.description}
                        </span>
                      )}
                      {o.detail && (
                        <span className="block truncate text-xs text-slate-500 dark:text-gray-400">
                          {o.detail}
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Modal>

      <ConfirmDialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        onConfirm={() => {
          if (asking)
            sam2.mutate({ labelId: asking.labelId, use: { model: asking.model.model_id } });
          setAsking(null);
        }}
        title={
          askedNotTested
            ? 'Use a model that was not tested?'
            : asked?.tooFew
              ? 'Use a model tested on too little?'
              : "Use a model that didn't beat base SAM2?"
        }
        message={`${
          askedNotTested
            ? NOT_TESTED_TEXT
            : asked?.tooFew
              ? `${asked.detail}.`
              : `On the ${frameNaming().words} kept aside, this model did not beat base SAM2 (${asked?.detail ?? ''}).`
        } Use it for ${target} anyway?`}
        confirmLabel="Use anyway"
      />
    </div>
  );
}

function Card({
  icon,
  title,
  note,
  children,
}: {
  icon: ReactNode;
  title: string;
  note: string;
  children: ReactNode;
}) {
  return (
    <section className="page-section overflow-hidden" aria-label={title}>
      <div className="page-section-header band">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-gray-400">
          {icon} {title}
        </h3>
        <span className="text-xs text-slate-500 dark:text-gray-400">{note}</span>
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="px-5 py-6 text-center text-xs text-slate-500 dark:text-gray-400">{children}</p>
  );
}

/** A label, then what it uses. On a phone the label sits above, so long names stay readable. */
function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-1 px-5 py-2.5 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 items-center gap-2 text-sm sm:w-36 sm:shrink-0">{label}</div>
      <div className="flex min-w-0 flex-1 items-center gap-3">{children}</div>
    </li>
  );
}

function LabelName({ label }: { label: Label }) {
  return (
    <>
      <span
        className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
        style={{ backgroundColor: label.color }}
      />
      <span className="truncate text-slate-700 dark:text-gray-200" title={label.name}>
        {label.name}
      </span>
    </>
  );
}

function Choice({
  name,
  detail,
  verdict,
  muted = false,
}: {
  name: string;
  detail?: string;
  verdict?: VerdictBadge;
  muted?: boolean;
}) {
  return (
    <div className="min-w-0 flex-1">
      {/* The chip goes under a name too long to leave it room. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span
          className={`max-w-full truncate text-sm ${muted ? 'text-slate-500 dark:text-gray-400' : 'font-medium text-slate-900 dark:text-gray-100'}`}
          title={name}
        >
          {name}
        </span>
        {verdict && <VerdictChip verdict={verdict} />}
      </div>
      {detail && (
        <div className="truncate text-xs text-slate-500 dark:text-gray-400" title={detail}>
          {detail}
        </div>
      )}
    </div>
  );
}

function VerdictChip({ verdict }: { verdict: VerdictBadge }) {
  if (verdict.tone === 'none') return null;
  return (
    <span
      className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[0.625rem] font-semibold ${VERDICT_CHIP[verdict.tone]}`}
      title={verdict.detail}
    >
      {verdict.label}
    </span>
  );
}
