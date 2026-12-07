import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Upload } from 'lucide-react';
import { getAIStatus, type Sam2Size } from '../../api/ai';
import {
  cancelDetectorUpload,
  finishDetectorUpload,
  uploadDetectorFile,
  uploadSam2Model,
  type DetectorUpload,
} from '../../api/modelUpload';
import { UPLOAD_SIZES } from '../../lib/finetuneSize';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { useWorkspaceKind } from '../../hooks/useWorkspaceKind';
import { YOLO_SIZE_NAME } from '../../lib/yoloTraining';
import { useToastStore } from '@/stores/toastStore';
import type { Label } from '../../api/labels';
import { extractErrorMessage } from '@/lib/apiErrors';

interface Props {
  workspaceId: string;
  /** The workspace's shape labels, which an uploaded model can be used for. */
  labels: Label[];
  /** Called when a model has been saved, so the model lists are fetched again. */
  onDone: (kind: 'sam2' | 'yolo') => void;
}

const ACCEPT = '.pt,.pth,.torch,.ckpt,.bin,.zip';

/** Returns the file name without its extension, as a starting name for the model. */
function stem(name: string): string {
  return name.replace(/\.(pt|pth|torch|ckpt|bin|zip)$/i, '').slice(0, 200);
}

/** What an uploaded SAM2 model was made for: any label, or one label (by its id). */
const GENERALIST = 'generalist';

/**
 * Uploads a model trained elsewhere: a SAM2 checkpoint made for any label (a generalist) or for
 * one label, used by AI Segment at once if asked, or a YOLOX detector whose classes are then
 * matched to labels (used by Detect). The server reads only the weights in the file, and keeps
 * the file once they fit the chosen model type.
 */
export default function UploadModelPanel({ workspaceId, labels, onDone }: Props) {
  const toast = useToastStore((s) => s.add);
  const formId = useId();
  const status = useQuery({
    queryKey: ['ai-status'],
    queryFn: getAIStatus,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  }).data;
  const offered = status?.upload_sizes ?? ['tiny', 'small', 'base_plus', 'large'];
  // MedSAM2 in CT scans workspaces only: it was trained on medical scans.
  const wsKind = useWorkspaceKind(workspaceId);
  const sizes = UPLOAD_SIZES.filter(
    (s) => offered.includes(s.value) && (s.value !== 'medsam2' || wsKind === 'ct'),
  );

  const [kind, setKind] = useState<'sam2' | 'yolo'>('sam2');
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [size, setSize] = useState<Sam2Size | 'auto'>('auto');
  // Empty until chosen: GENERALIST or a label id.
  const [category, setCategory] = useState('');
  // Whether AI Segment uses it at once: for its label by default, not for all labels unless
  // asked. Null until the box is changed.
  const [useNow, setUseNow] = useState<boolean | null>(null);
  const [pending, setPending] = useState<DetectorUpload | null>(null);
  const [classes, setClasses] = useState<(string | null)[]>([]);
  const [sending, setSending] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Changed on each reset, so the file field is emptied too.
  const [fileKey, setFileKey] = useState(0);
  const abort = useRef<AbortController | null>(null);
  const pendingRef = useRef<DetectorUpload | null>(null);
  useEffect(() => {
    pendingRef.current = pending;
  });
  // Leaving the page stops an upload still sending and deletes a detector file read but not
  // kept, as Cancel does; otherwise a file of up to 2 GB would go on uploading unseen.
  useEffect(
    () => () => {
      abort.current?.abort();
      const left = pendingRef.current;
      if (left) void cancelDetectorUpload(workspaceId, left.pending_id).catch(() => {});
    },
    [workspaceId],
  );

  const reset = () => {
    setKind('sam2');
    setFile(null);
    setName('');
    setDescription('');
    setSize('auto');
    setCategory('');
    setUseNow(null);
    setPending(null);
    setClasses([]);
    setSending(null);
    setSaving(false);
    setError(null);
    setFileKey((k) => k + 1);
  };

  const cancel = () => {
    abort.current?.abort();
    abort.current = null;
    // A detector file that was read but not saved is deleted on the server.
    if (pending) void cancelDetectorUpload(workspaceId, pending.pending_id).catch(() => {});
    reset();
  };

  const busy = sending !== null || saving;
  const generalist = category === GENERALIST;
  const useIt = useNow ?? (category !== '' && !generalist);
  const categoryLabel = labels.find((l) => l.id === category);
  const chosenSize = size === 'auto' || sizes.some((s) => s.value === size) ? size : 'auto';
  // MedSAM2 has the weights of SAM2 Tiny, so the file cannot tell them apart: found from the
  // file, a file named MedSAM2 is MedSAM2 where it is offered.
  const sentSize =
    chosenSize === 'auto' &&
    sizes.some((s) => s.value === 'medsam2') &&
    /medsam/i.test(file?.name ?? '')
      ? 'medsam2'
      : chosenSize;

  const send = async () => {
    if (!file) return;
    setError(null);
    setSending(0);
    const controller = new AbortController();
    abort.current = controller;
    try {
      if (kind === 'sam2') {
        await uploadSam2Model(
          workspaceId,
          file,
          {
            size: sentSize,
            labelId: categoryLabel?.id ?? null,
            name: name.trim() || stem(file.name),
            description: description.trim(),
            use: useIt ? (generalist ? 'all' : 'label') : 'none',
          },
          setSending,
          controller.signal,
        );
        toast('success', 'Model uploaded');
        reset();
        onDone('sam2');
        return;
      }
      const read = await uploadDetectorFile(workspaceId, file, setSending, controller.signal);
      // A class named as a label of the workspace is matched to it.
      const byName = new Map(labels.map((l) => [l.name.trim().toLowerCase(), l.id]));
      setClasses(
        Array.from(
          { length: read.num_classes },
          (_, i) => byName.get((read.class_names?.[i] ?? '').trim().toLowerCase()) ?? null,
        ),
      );
      if (!name.trim()) setName(read.name || stem(file.name));
      if (!description.trim() && read.description) setDescription(read.description);
      setPending(read);
    } catch (err) {
      if (!controller.signal.aborted) setError(extractErrorMessage(err, 'The upload failed'));
    } finally {
      abort.current = null;
      setSending(null);
    }
  };

  const keep = async () => {
    if (!pending) return;
    setError(null);
    setSaving(true);
    try {
      await finishDetectorUpload(
        workspaceId,
        pending.pending_id,
        name.trim(),
        classes,
        description.trim(),
      );
      toast('success', 'Detector uploaded');
      reset();
      onDone('yolo');
    } catch (err) {
      setError(extractErrorMessage(err, 'The detector could not be kept'));
      setSaving(false);
    }
  };

  const matched = classes.filter(Boolean).length;
  const canSend =
    !!file && !busy && (kind === 'yolo' || (sizes.length > 0 && (generalist || !!categoryLabel)));

  return (
    <section className="page-section max-w-2xl overflow-hidden" aria-label="Upload a model">
      <div className="page-section-header band">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
          <Upload size={12} className="text-brand-500" />
          {pending ? 'Match the classes to labels' : 'Upload a model'}
        </h3>
      </div>
      <div className="px-5 py-4">
        {pending ? (
          <div className="space-y-3">
            <p className="text-sm text-slate-600">
              A YOLOX-{YOLO_SIZE_NAME[pending.model_size] ?? pending.model_size} with{' '}
              {pending.num_classes} {pending.num_classes === 1 ? 'class' : 'classes'}. Choose the
              label each class is. Classes left out are not detected.
            </p>
            {pending.names_from === 'coco' && (
              <p className="text-xs text-slate-400">
                The names shown are COCO&apos;s, in case it was trained on COCO.
              </p>
            )}
            <label className="block">
              <span className="field-label">Name</span>
              <input
                className="input mt-1"
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="block">
              <span className="field-label">Description (optional)</span>
              <input
                className="input mt-1"
                value={description}
                maxLength={MAX_LENGTH.modelDescription}
                placeholder="Brief description of this model"
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200">
              <table className="w-full text-sm">
                <tbody className="divide-y divide-slate-200">
                  {classes.map((chosen, i) => {
                    const said = pending.class_names?.[i];
                    return (
                      <tr key={i}>
                        <td className="w-1/2 px-3 py-1.5 text-slate-600">
                          <span className="mono text-slate-400">{i}</span>
                          {said && <span className="ml-2">{said}</span>}
                        </td>
                        <td className="px-3 py-1.5">
                          <select
                            aria-label={`Label for class ${i}${said ? ` (${said})` : ''}`}
                            className="input py-1"
                            value={chosen ?? ''}
                            onChange={(e) =>
                              setClasses((old) =>
                                old.map((c, j) => (j === i ? e.target.value || null : c)),
                              )
                            }
                          >
                            <option value="">Leave out</option>
                            {labels.map((l) => (
                              <option key={l.id} value={l.id}>
                                {l.name}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-400">
              {matched} of {classes.length} matched.
            </p>
            {error && <p className="text-sm text-red-600">{error}</p>}
          </div>
        ) : (
          <div className="space-y-3">
            <fieldset className="flex gap-4 text-sm" disabled={busy}>
              <legend className="sr-only">Kind of model</legend>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name={`${formId}-kind`}
                  checked={kind === 'sam2'}
                  onChange={() => setKind('sam2')}
                />
                SAM2 (outlines, for AI Segment)
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name={`${formId}-kind`}
                  checked={kind === 'yolo'}
                  onChange={() => setKind('yolo')}
                />
                YOLOX (boxes, for Detect)
              </label>
            </fieldset>
            <label className="block">
              <span className="field-label">File</span>
              <input
                key={fileKey}
                type="file"
                accept={ACCEPT}
                disabled={busy}
                className="mt-1 block w-full text-sm"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError(null);
                }}
              />
            </label>
            <p className="text-xs text-slate-400">
              A checkpoint (.pt, .pth, .torch, .ckpt, .bin) or a model downloaded from Annotate HQ
              (.zip), up to 2 GB. Only its weights are read.
            </p>
            {kind === 'sam2' && (
              <>
                <label className="block">
                  <span className="field-label">Which SAM2</span>
                  <select
                    className="input mt-1"
                    value={chosenSize}
                    disabled={busy}
                    onChange={(e) => setSize(e.target.value as Sam2Size | 'auto')}
                  >
                    <option value="auto">Found from the file</option>
                    {sizes.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
                {sentSize === 'medsam2' && (
                  <p className="text-xs text-amber-700">
                    MedSAM2&apos;s licence allows research and education only.
                  </p>
                )}
                {chosenSize === 'auto' && sizes.some((s) => s.value === 'medsam2') && (
                  <p className="text-xs text-slate-400">A MedSAM2 file is chosen by name.</p>
                )}
                <label className="block">
                  <span className="field-label">Category</span>
                  <select
                    className="input mt-1"
                    value={category}
                    disabled={busy}
                    onChange={(e) => {
                      setCategory(e.target.value);
                      setUseNow(null);
                    }}
                  >
                    <option value="">Choose a category</option>
                    <option value={GENERALIST}>Generalist (any label)</option>
                    <optgroup label="Trained on a label">
                      {labels.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
                {category !== '' && (
                  <label className="flex items-center gap-2 text-sm text-slate-700">
                    <input
                      type="checkbox"
                      checked={useIt}
                      disabled={busy}
                      onChange={(e) => setUseNow(e.target.checked)}
                    />
                    {generalist
                      ? 'Use it for all labels in AI Segment'
                      : `Use it for ${categoryLabel?.name ?? 'this label'} in AI Segment`}
                  </label>
                )}
              </>
            )}
            <label className="block">
              <span className="field-label">Name</span>
              <input
                className="input mt-1"
                value={name}
                maxLength={200}
                disabled={busy}
                placeholder={file ? stem(file.name) : 'The file name'}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="block">
              <span className="field-label">Description (optional)</span>
              <input
                className="input mt-1"
                value={description}
                maxLength={MAX_LENGTH.modelDescription}
                disabled={busy}
                placeholder="Brief description of this model"
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            {sending !== null && (
              <div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-brand-500 transition-all"
                    style={{ width: `${sending}%` }}
                  />
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  {sending < 100 ? `Uploading… ${sending}%` : 'Checking the weights…'}
                </p>
              </div>
            )}
            {error && <p className="text-sm text-red-600">{error}</p>}
          </div>
        )}
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
        {(busy || pending || file) && (
          <button className="btn-secondary" onClick={cancel}>
            Cancel
          </button>
        )}
        {pending ? (
          <button
            className="btn-primary"
            disabled={matched === 0 || saving}
            onClick={() => void keep()}
          >
            {saving && <Loader2 size={13} className="animate-spin" />}
            Keep the detector
          </button>
        ) : (
          <button className="btn-primary" disabled={!canSend} onClick={() => void send()}>
            {sending !== null && <Loader2 size={13} className="animate-spin" />}
            {kind === 'sam2' ? 'Upload' : 'Upload and read'}
          </button>
        )}
      </div>
    </section>
  );
}
