import { Loader2 } from 'lucide-react';
import type { TrainingSource } from '../../api/ai';
import type { Label } from '../../api/labels';
import type { WorkspaceYoloForm } from '../../hooks/useWorkspaceYoloForm';
import ModelNameField from '../finetune/ModelNameField';
import FramePickField from '../finetune/FramePickField';
import { TRAINING_SOURCES, TRAINING_SOURCE_HELP } from '../../lib/trainingSource';
import {
  YOLO_SIZE_HELP,
  YOLO_SIZE_NAME,
  namesInWords,
  neverShownWords,
} from '../../lib/yoloTraining';
import { useFrameNaming } from '@/lib/frameNaming';
import { extractErrorMessage } from '@/lib/apiErrors';
import ClipsFromNote from './ClipsFromNote';

interface Props {
  form: WorkspaceYoloForm;
  shapeLabels: Label[];
  /** Prefix for the fields' ids, unique to the dialog. */
  formId: string;
}

/** The Models page's fields for a YOLO detector. The form state lives in
 *  useWorkspaceYoloForm, so the Train window's footer can start the training. */
export default function WorkspaceYoloFields({ form, shapeLabels, formId }: Props) {
  const names = namesInWords(form.labels.map((l) => l.name));
  // In a CT scans workspace, detectors train on slices, so the text says slices
  // (lib/frameNaming).
  const naming = useFrameNaming();
  const frames = (n: number) => naming.count(n);
  const nSamples = form.selected.length;
  const withFrames = form.samples.filter((s) => s.framesByNumber.size > 0);

  return (
    <>
      <fieldset className="field-stack">
        <legend className="field-label">Labels to find</legend>
        <div className="max-h-36 divide-y divide-slate-50 overflow-y-auto rounded-lg border border-slate-200">
          {shapeLabels.map((l) => (
            <label
              key={l.id}
              className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
            >
              <input
                type="checkbox"
                checked={form.chosen.has(l.id)}
                onChange={() => form.toggle(l.id)}
              />
              <span
                className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                style={{ backgroundColor: l.color }}
              />
              <span className="truncate">{l.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-yolo-source`}>
          Train on
        </label>
        <select
          id={`${formId}-yolo-source`}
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
            disabled={!form.people || form.people.length === 0}
          >
            {(!form.people || form.people.length === 0) && (
              <option value="">Nobody has drawn these labels yet</option>
            )}
            {form.people?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.shapes} shape{p.shapes === 1 ? '' : 's'})
              </option>
            ))}
          </select>
        )}
        <p className="text-[0.6875rem] text-slate-400">{TRAINING_SOURCE_HELP[form.source]}</p>
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-yolo-size`}>
          Detector size
        </label>
        <select
          id={`${formId}-yolo-size`}
          value={form.size}
          onChange={(e) => form.setSize(e.target.value as typeof form.size)}
          className="input"
        >
          {form.sizes.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <p className="text-[0.6875rem] text-slate-400">{YOLO_SIZE_HELP}</p>
      </div>
      <div className="field-stack">
        <div className="flex items-center justify-between">
          <label className="field-label">Samples to train on</label>
          {withFrames.length > 0 && (
            <div className="flex items-center gap-2 text-[0.6875rem]">
              <button
                type="button"
                className="text-brand-600 hover:underline"
                onClick={() => form.setSelectedIds(new Set(withFrames.map((s) => s.sampleId)))}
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
        {form.labels.length === 0 ? (
          <p className="py-1 text-xs text-slate-500">Tick at least one label to find.</p>
        ) : form.samplesLoading ? (
          <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
            <Loader2 size={13} className="animate-spin" /> Finding samples with {names} annotations…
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
            {form.people && form.people.length === 0
              ? `Nobody has drawn ${names} yet.`
              : 'Choose whose annotations to train on.'}
          </p>
        ) : form.samples.length === 0 ? (
          <p className="py-1 text-xs text-amber-600">
            No sample has <strong>{names}</strong> shapes to train on from this choice.
          </p>
        ) : (
          <div className="max-h-44 divide-y divide-slate-50 overflow-y-auto rounded-lg border border-slate-200">
            {form.samples.map((s) => {
              const n = s.framesByNumber.size;
              const checked = form.selectedIds.has(s.sampleId);
              return (
                <label
                  key={s.sampleId}
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    disabled={n === 0}
                    checked={checked && n > 0}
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
                    {s.sourceTag ? `${s.sourceTag} · ` : ''}
                    {frames(n)}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-yolo-frames`}>
          {naming.Words}
        </label>
        <FramePickField
          id={`${formId}-yolo-frames`}
          value={form.frames}
          onChange={form.setFrames}
          naming={naming}
          counts={{ total: form.frameCount, picked: form.pickedCount }}
          selectClassName="input"
          inputClassName="input w-28"
          noteClassName="text-[0.6875rem] text-slate-400"
          errorClassName="text-[0.6875rem] text-red-600"
        />
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-yolo-name`}>
          Detector name
        </label>
        <ModelNameField
          id={`${formId}-yolo-name`}
          value={form.name}
          onChange={form.setName}
          suggestion={form.placeholder}
          className="input"
        />
      </div>
      <p className="text-xs text-slate-400">
        Trains a {YOLO_SIZE_NAME[form.size]} detector to find <strong>{names || 'nothing'}</strong>{' '}
        on{' '}
        {form.sentCount < form.pickedCount
          ? `${form.sentCount} of the ${naming.count(form.pickedCount)}, spread evenly,`
          : frames(form.pickedCount)}{' '}
        from the {nSamples} selected sample{nSamples === 1 ? '' : 's'}.
        {nSamples > 0 && form.pickedCount < 2 && ` At least 2 ${naming.words} are needed.`} The AI
        service keeps some {naming.words} aside to score it. Each {naming.thing} loads in the
        browser to capture {naming.words}, so keep this tab open.
      </p>
      {form.neverShown.length > 0 && (
        <p className="text-xs text-amber-600">{neverShownWords(form.neverShown)}</p>
      )}
    </>
  );
}
