import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FolderOpen, Upload } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import { fetchAppConfig } from '@/api/config';
import type { StreamQuality } from '@/api/media';
import { extractErrorMessage } from '@/lib/apiErrors';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { fileSize } from '@/lib/fileSize';
import { FRAME_RATE_CHOICES, KEEP_ORIGINAL } from '@/lib/streamQuality';
import {
  MAX_ZIP_FILES,
  uploadBatch,
  uploadUnits,
  type PickedFile,
  type UploadUnit,
} from '@/lib/uploadBatch';
import { SCAN_FORMATS_TEXT, VIDEO_FORMATS_TEXT, acceptFor, refusalFor } from '@/lib/videoFormats';
import { useToastStore } from '@/stores/toastStore';
import type { WorkspaceKind } from '@/types';

interface Props {
  workspaceId: string;
  kind: WorkspaceKind | undefined;
  /** Names of the datasets already in the workspace. */
  existingNames: Set<string>;
  onClose: () => void;
  /** Called once the datasets are created. */
  onCreated: () => void;
}

interface Row extends UploadUnit {
  /** Why it cannot be uploaded, or null. */
  blocked: string | null;
  /** A dataset of this name is already in the workspace. */
  known: boolean;
}

const QUALITIES: { q: StreamQuality; text: string }[] = [
  { q: KEEP_ORIGINAL, text: 'Original resolution' },
  { q: '1080p', text: '1080p at most' },
  { q: '720p', text: '720p at most' },
];

/** Reads the files of a drop, going into dropped folders. The entries are
 *  taken before anything is awaited: the browser empties the drop after. */
async function droppedFiles(dt: DataTransfer): Promise<PickedFile[]> {
  const entries = [...dt.items]
    .map((item) => item.webkitGetAsEntry?.() ?? null)
    .filter((e): e is FileSystemEntry => e !== null);
  if (entries.length === 0) return [...dt.files].map((file) => ({ file, path: file.name }));
  const out: PickedFile[] = [];
  async function walk(entry: FileSystemEntry, folder: string): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      ).catch(() => null);
      if (file) out.push({ file, path: folder + file.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // A folder is read in parts: readEntries returns nothing once all are read.
      for (;;) {
        const part = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject),
        ).catch(() => []);
        if (part.length === 0) break;
        for (const child of part) await walk(child, `${folder}${entry.name}/`);
      }
    }
  }
  for (const entry of entries) await walk(entry, '');
  return out;
}

/** Whether a file is a DICOM file, from the "DICM" mark DICOM files carry
 *  after their first 128 bytes. Scanners often write them with no extension. */
async function isDicom(file: File): Promise<boolean> {
  if (file.size < 132) return false;
  try {
    const mark = new Uint8Array(await file.slice(128, 132).arrayBuffer());
    return String.fromCharCode(...mark) === 'DICM';
  } catch {
    return false;
  }
}

const isDcm = (p: PickedFile) => p.file.name.toLowerCase().endsWith('.dcm');

/** Uploads several videos or scans at once, each into a new dataset of the
 *  workspace, with one resolution and frame rate for all the videos. */
export default function MultiUploadDialog({
  workspaceId,
  kind,
  existingNames,
  onClose,
  onCreated,
}: Props) {
  const ct = kind === 'ct';
  const noun = ct ? 'scan' : 'video';
  const toast = useToastStore((s) => s.add);
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const fpsId = useId();
  const [picked, setPicked] = useState<PickedFile[]>([]);
  // Files the workspace does not take (other types, from a folder), counted only.
  const [leftOut, setLeftOut] = useState(0);
  // DICOM files without the .dcm extension, found by their content (CT only).
  const [dicomKeys, setDicomKeys] = useState<Set<string>>(new Set());
  // Files unticked by the person, or ticked although a dataset of that name exists.
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const [quality, setQuality] = useState<StreamQuality>(KEEP_ORIGINAL);
  const [fps, setFps] = useState<number | null>(null);
  const [keepSound, setKeepSound] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [maxBytes, setMaxBytes] = useState<number | null>(null);

  useEffect(() => {
    fetchAppConfig()
      .then((c) => setMaxBytes(c.max_upload_bytes))
      .catch(() => {
        /* With the limit unknown, the server answers 413 if needed. */
      });
  }, []);

  const keyOf = (p: PickedFile) => `${p.path}|${p.file.size}|${p.file.lastModified}`;

  async function add(files: PickedFile[]) {
    // The DICOMDIR of a disc lists its slices and holds no image.
    const offered = ct ? files.filter((p) => p.file.name.toUpperCase() !== 'DICOMDIR') : files;
    const fit = offered.filter((p) => !refusalFor(p.file.name, kind));
    // In a CT scans workspace, a file of no known type may be a DICOM slice.
    const found = ct
      ? (
          await Promise.all(
            offered
              .filter((p) => refusalFor(p.file.name, kind))
              .map(async (p) => ((await isDicom(p.file)) ? p : null)),
          )
        ).filter((p): p is PickedFile => p !== null)
      : [];
    if (found.length > 0) setDicomKeys((before) => new Set([...before, ...found.map(keyOf)]));
    setLeftOut((n) => n + files.length - fit.length - found.length);
    setPicked((before) => {
      const seen = new Set(before.map(keyOf));
      return [...before, ...[...fit, ...found].filter((p) => !seen.has(keyOf(p)))];
    });
  }

  const rows: Row[] = useMemo(
    () =>
      uploadUnits(picked, (p) => isDcm(p) || dicomKeys.has(keyOf(p)), MAX_LENGTH.datasetName).map(
        (unit) => {
          let blocked: string | null = null;
          if (maxBytes != null && unit.size > maxBytes)
            blocked = `Larger than ${Math.floor(maxBytes / 1024 ** 3)} GB`;
          else if (unit.files.length > MAX_ZIP_FILES)
            blocked = `More than ${MAX_ZIP_FILES.toLocaleString()} files`;
          return { ...unit, blocked, known: existingNames.has(unit.name) };
        },
      ),
    [picked, dicomKeys, maxBytes, existingNames],
  );

  const included = (r: Row) => !r.blocked && r.known === toggled.has(r.key);
  const chosen = rows.filter(included);

  async function start() {
    setBusy(true);
    const { notCreated, error } = await uploadBatch(workspaceId, chosen, {
      quality,
      fps,
      keepSound,
    });
    onCreated();
    if (notCreated.length > 0)
      toast(
        'error',
        `${notCreated.length === 1 ? notCreated[0] : `${notCreated.length} files`} not uploaded: ${extractErrorMessage(error, 'the dataset could not be created')}`,
        { cause: error },
      );
    onClose();
  }

  const formats = ct ? SCAN_FORMATS_TEXT : VIDEO_FORMATS_TEXT;

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title={ct ? 'Upload scans' : 'Upload videos'}
      width="max-w-lg"
      footer={
        <div className="flex justify-end gap-2">
          <button className="btn-secondary text-xs" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn-primary text-xs"
            disabled={chosen.length === 0 || busy}
            onClick={() => void start()}
          >
            {busy
              ? 'Creating datasets…'
              : chosen.length === 0
                ? 'Upload'
                : `Upload ${chosen.length} ${chosen.length === 1 ? noun : `${noun}s`}`}
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <div
          className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed py-6 transition-colors ${
            dragging ? 'border-brand-400 bg-brand-50/30' : 'border-slate-300'
          }`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void droppedFiles(e.dataTransfer).then(add);
          }}
        >
          <p className="text-sm text-slate-600">Drop files or folders here</p>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-secondary text-xs gap-1.5"
              onClick={() => filesRef.current?.click()}
            >
              <Upload size={13} /> Choose files
            </button>
            <button
              type="button"
              className="btn-secondary text-xs gap-1.5"
              onClick={() => folderRef.current?.click()}
            >
              <FolderOpen size={13} /> Choose a folder
            </button>
          </div>
          <p className="text-xs text-slate-400" title={formats}>
            {ct
              ? 'One dataset per scan, named after its file or DICOM folder'
              : 'One dataset per video, named after its file'}
          </p>
          <input
            ref={filesRef}
            type="file"
            multiple
            accept={acceptFor(kind)}
            aria-label={ct ? 'Scan files' : 'Video files'}
            className="hidden"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              void add(files.map((file) => ({ file, path: file.name })));
            }}
          />
          <input
            ref={folderRef}
            type="file"
            // Picks a whole folder, with its subfolders.
            {...{ webkitdirectory: '' }}
            aria-label="Folder"
            className="hidden"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              void add(files.map((file) => ({ file, path: file.webkitRelativePath || file.name })));
            }}
          />
        </div>

        {rows.length > 0 && (
          <div>
            <ul className="max-h-60 overflow-y-auto divide-y divide-slate-100 rounded border border-slate-200">
              {rows.map((r) => {
                const key = r.key;
                return (
                  <li key={key} className="flex items-start gap-2 px-3 py-1.5">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      aria-label={r.name}
                      checked={included(r)}
                      disabled={!!r.blocked || busy}
                      onChange={() =>
                        setToggled((t) => {
                          const next = new Set(t);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        })
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2">
                        <span
                          className="truncate text-sm text-slate-800"
                          title={r.zip ? r.key : r.files[0]!.path}
                        >
                          {r.name}
                        </span>
                        {r.zip && (
                          <span className="flex-shrink-0 text-xs text-slate-500">
                            {r.files.length.toLocaleString()} DICOM files
                          </span>
                        )}
                        <span className="ml-auto flex-shrink-0 text-xs tabular-nums text-slate-400">
                          {fileSize(r.size)}
                        </span>
                      </div>
                      {(r.blocked || r.known) && (
                        <p className="text-xs text-amber-700">
                          {r.blocked ?? 'A dataset of this name is already here'}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {leftOut > 0 && (
              <p className="mt-1 text-xs text-slate-500" title={formats}>
                {leftOut === 1 ? '1 file' : `${leftOut} files`} of another type left out
              </p>
            )}
          </div>
        )}
        {rows.length === 0 && leftOut > 0 && (
          <p className="text-xs text-slate-500" title={formats}>
            No {noun} among the {leftOut === 1 ? 'file' : `${leftOut} files`}
          </p>
        )}

        {!ct && (
          <div className="grid grid-cols-2 gap-4">
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                Resolution
              </legend>
              {QUALITIES.map(({ q, text }) => (
                <label
                  key={q}
                  className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer"
                >
                  <input
                    type="radio"
                    name="batch-quality"
                    value={q}
                    checked={quality === q}
                    onChange={() => setQuality(q)}
                  />
                  {text}
                </label>
              ))}
            </fieldset>
            <div className="space-y-1.5">
              <label
                className="text-xs font-medium text-slate-500 uppercase tracking-wide"
                htmlFor={fpsId}
              >
                Frame rate
              </label>
              <select
                id={fpsId}
                className="input py-1 text-sm"
                value={fps == null ? 'source' : String(fps)}
                onChange={(e) =>
                  setFps(e.target.value === 'source' ? null : Number(e.target.value))
                }
                title="A video at or below this rate keeps its own. The frame rate is fixed once a video is uploaded; the resolution can be changed later."
              >
                <option value="source">Original frame rate</option>
                {FRAME_RATE_CHOICES.map((r) => (
                  <option key={r} value={r}>
                    {r} fps at most
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={keepSound}
                onChange={(e) => setKeepSound(e.target.checked)}
              />
              Keep the sound
            </label>
          </div>
        )}
      </div>
    </Modal>
  );
}
