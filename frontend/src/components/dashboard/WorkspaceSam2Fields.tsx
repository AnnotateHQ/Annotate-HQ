import { Loader2 } from 'lucide-react';
import type { FinetuneSize, TrainingSource } from '../../api/ai';
import type { Label } from '../../api/labels';
import type { WorkspaceSam2Form } from '../../hooks/useWorkspaceSam2Form';
import ModelNameField from '../finetune/ModelNameField';
import FramePickField from '../finetune/FramePickField';
import { TRAINING_SOURCES, TRAINING_SOURCE_HELP } from '../../lib/trainingSource';
import { FINETUNE_SIZE_HELP, FINETUNE_SIZE_NAME } from '../../lib/finetuneSize';
import { useFrameNaming } from '@/lib/frameNaming';
import { extractErrorMessage } from '@/lib/apiErrors';
import ClipsFromNote from './ClipsFromNote';

interface Props {
  form: WorkspaceSam2Form;
  shapeLabels: Label[];
  /** Prefix for the fields' ids, unique to the dialog. */
  formId: string;
}

const examples = (n: number) => `${n} example${n === 1 ? '' : 's'}`;

/** The Models page's fields for a SAM2 fine-tune. The form state lives in
 *  useWorkspaceSam2Form, so the Train window's footer can start the training. */
export default function WorkspaceSam2Fields({ form, shapeLabels, formId }: Props) {
  // In a CT scans workspace, models train on slices, so the text says slices (lib/frameNaming).
  const naming = useFrameNaming();
  const { label, plan, people } = form;
  const trainedCount =
    plan.sentExamples < plan.trainExamples
      ? `${plan.sentExamples} of ${plan.trainExamples} examples, spread evenly,`
      : examples(plan.trainExamples);

  return (
    <>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-label`}>
          Label
        </label>
        <select
          id={`${formId}-label`}
          value={label?.id ?? ''}
          onChange={(e) => form.chooseLabel(e.target.value)}
          className="input"
        >
          {shapeLabels.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-source`}>
          Train on
        </label>
        <select
          id={`${formId}-source`}
          value={form.source}
          onChange={(e) => form.setSource(e.target.value as TrainingSource)}
          className="input"
        >
          {TRAINING_SOURCES.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {form.source === 'person' && (
          <select
            aria-label="Whose annotations"
            value={form.person}
            onChange={(e) => form.setPerson(e.target.value)}
            className="input mt-1.5"
            disabled={people.length === 0}
          >
            {people.length === 0 && <option value="">Nobody has drawn {label?.name} yet</option>}
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.shapes} shape{p.shapes === 1 ? '' : 's'})
              </option>
            ))}
          </select>
        )}
        <p className="text-[0.6875rem] text-slate-400">{TRAINING_SOURCE_HELP[form.source]}</p>
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-size`}>
          Model size
        </label>
        <select
          id={`${formId}-size`}
          value={form.size}
          onChange={(e) => form.setSize(e.target.value as FinetuneSize)}
          className="input"
        >
          {form.sizes.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <p className="text-[0.6875rem] text-slate-400">{FINETUNE_SIZE_HELP[form.size]}</p>
      </div>
      <div className="field-stack">
        <div className="flex items-center justify-between">
          <label className="field-label">Samples to train on</label>
          {form.samples.length > 0 && (
            <div className="flex items-center gap-2 text-[0.6875rem]">
              <button
                type="button"
                className="text-brand-600 hover:underline"
                onClick={() =>
                  form.setSelectedIds(
                    new Set(form.samples.filter((s) => s.exampleCount > 0).map((s) => s.sampleId)),
                  )
                }
              >
                All
              </button>
              <button
                type="button"
                className="text-slate-500 hover:underline"
                onClick={() => form.setSelectedIds(new Set())}
              >
                None
              </button>
            </div>
          )}
        </div>
        {form.samplesLoading ? (
          <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
            <Loader2 size={13} className="animate-spin" /> Finding samples with {label?.name}{' '}
            annotations…
          </div>
        ) : form.samplesError ? (
          <p className="py-1 text-xs text-red-600">
            {extractErrorMessage(form.samplesError, 'Could not read the annotations.')}{' '}
            <button
              type="button"
              className="text-brand-600 underline"
              onClick={form.refetchSamples}
            >
              Try again
            </button>
          </p>
        ) : form.needsPerson ? (
          <p className="py-1 text-xs text-slate-500">
            {people.length === 0 && form.peopleListed
              ? `Nobody has drawn ${label?.name} yet.`
              : 'Choose whose annotations to train on.'}
          </p>
        ) : form.samples.length === 0 ? (
          <p className="py-1 text-xs text-amber-600">
            No sample has <strong>{label?.name}</strong> shapes to train on from this choice.
          </p>
        ) : (
          <div className="max-h-44 divide-y divide-slate-50 overflow-y-auto rounded-lg border border-slate-200">
            {form.samples.map((s) => {
              const checked = form.selectedIds.has(s.sampleId);
              return (
                <label
                  key={s.sampleId}
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    disabled={s.exampleCount === 0}
                    checked={checked && s.exampleCount > 0}
                    onChange={() =>
                      form.setSelectedIds((prev) => {
                        const next = new Set(prev);
                        if (checked) next.delete(s.sampleId);
                        else next.add(s.sampleId);
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0 flex-1 text-slate-700">
                    <span className="block truncate">
                      <span className="text-slate-400">{s.datasetName} / </span>
                      {s.sampleName}
                    </span>
                    {s.note && (
                      <span className="block whitespace-pre-line text-amber-600">{s.note}</span>
                    )}
                    <ClipsFromNote from={s.clipsFrom} />
                  </span>
                  <span className="shrink-0 text-slate-400">
                    {s.sourceTag} · {s.exampleCount} ex.
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-frames`}>
          {naming.Words}
        </label>
        <FramePickField
          id={`${formId}-frames`}
          value={form.frames}
          onChange={form.setFrames}
          naming={naming}
          counts={{ total: plan.framesWithShapes, picked: plan.framesTaken }}
          selectClassName="input"
          inputClassName="input w-28"
          noteClassName="text-[0.6875rem] text-slate-400"
          errorClassName="text-[0.6875rem] text-red-600"
        />
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-name`}>
          Model name
        </label>
        <ModelNameField
          id={`${formId}-name`}
          value={form.name}
          onChange={form.setName}
          suggestion={form.suggestion}
          className="input"
        />
      </div>
      <p className="text-xs text-slate-400">
        Trains one {FINETUNE_SIZE_NAME[form.size]} model on <strong>{label?.name}</strong>{' '}
        annotations from the {form.selected.length} selected sample
        {form.selected.length === 1 ? '' : 's'}
        {plan.heldOut ? (
          <>
            : {trainedCount} to train on, while <strong>{plan.heldOut.datasetName}</strong> (
            {examples(plan.heldOut.examples)}) is kept aside to test the finished model against base
            SAM2.
          </>
        ) : (
          <> ({trainedCount}).</>
        )}
        {form.selected.length > 0 && plan.trainExamples < 2 && ' At least 2 examples are needed.'}{' '}
        Each {naming.thing} loads in the browser to capture {naming.words}, so keep this tab open.
      </p>
    </>
  );
}
