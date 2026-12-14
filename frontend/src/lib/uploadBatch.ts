import { createDataset, fetchDataset } from '@/api/datasets';
import type { StreamQuality } from '@/api/media';
import { extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { FILE_UNREADABLE, fileReadable } from '@/lib/fileReadable';
import { sentAlready, storedName } from '@/lib/uploadOutcome';
import { isScanName } from '@/lib/videoFormats';
import { storeZip } from '@/lib/zipStore';
import { useToastStore } from '@/stores/toastStore';
import { UploadStopped, useUploadStore } from '@/stores/uploadStore';

/**
 * Several files uploaded at once from the workspace page, each into a dataset
 * of its own. The datasets are created first, so they are all on the page at
 * once; the files then upload one after the other, which is faster for each
 * than sending them side by side. Batches started while one is still sending
 * wait for it.
 *
 * The DICOM slices of a folder are one scan: they upload as one zip, made in
 * the browser when their turn comes (see zipStore).
 */

/** A picked file, with its path inside the folder it was picked or dropped
 *  with (its name when it came on its own). */
export interface PickedFile {
  file: File;
  path: string;
}

/** What becomes one dataset: one file, or the DICOM slices of one folder. */
export interface UploadUnit {
  /** Tells units apart in a list. */
  key: string;
  /** The name of the dataset made for it. */
  name: string;
  files: PickedFile[];
  /** The files go in one zip. */
  zip: boolean;
  size: number;
}

export interface BatchSettings {
  quality: StreamQuality;
  /** null keeps each video's own frame rate. */
  fps: number | null;
  /** Keep each video's sound; true when left out. */
  keepSound?: boolean;
}

/** The most files a zip may hold, as the server checks it (scan_service.MAX_ZIP_MEMBERS). */
export const MAX_ZIP_FILES = 20_000;

const stem = (name: string) => name.replace(/\.nii\.gz$/i, '').replace(/\.[^./]+$/, '');
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const lastPart = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * The datasets some picked files make: one per file, except DICOM slices
 * (`dicom`), which make one per folder. A dataset is named after its file
 * without the extension, or after the folder of its slices; two of the same
 * name are told apart by their path inside the folder picked, and by their
 * extension when that is still not enough. In the order of their paths.
 */
export function uploadUnits(
  files: PickedFile[],
  dicom: (p: PickedFile) => boolean,
  maxLength: number,
): UploadUnit[] {
  // The folder picked or dropped, the same at the start of every path.
  const top = files[0]?.path.split('/')[0] ?? '';
  const shared = files.every((p) => p.path.startsWith(`${top}/`));
  const inside = (path: string) => (shared && path !== top ? path.slice(top.length + 1) : path);
  const units: {
    own: string;
    full: string;
    whole: string;
    key: string;
    files: PickedFile[];
    zip: boolean;
  }[] = [];
  const byFolder = new Map<string, PickedFile[]>();
  for (const p of files) {
    if (!dicom(p)) {
      units.push({
        own: stem(p.file.name),
        full: stem(inside(p.path)),
        whole: inside(p.path),
        key: p.path,
        files: [p],
        zip: false,
      });
      continue;
    }
    const folder = folderOf(p.path);
    const list = byFolder.get(folder);
    if (list) list.push(p);
    else byFolder.set(folder, [p]);
  }
  for (const [folder, group] of byFolder) {
    const one = group.length === 1 && group[0]!.file.name.toLowerCase().endsWith('.dcm');
    if (one) {
      const p = group[0]!;
      units.push({
        own: stem(p.file.name),
        full: stem(inside(p.path)),
        whole: inside(p.path),
        key: p.path,
        files: group,
        zip: false,
      });
    } else {
      const own = lastPart(folder) || 'DICOM files';
      const full = (folder && inside(folder)) || own;
      units.push({ own, full, whole: full, key: `${folder}/`, files: group, zip: true });
    }
  }
  const count = (pick: (u: (typeof units)[number]) => string) => {
    const n = new Map<string, number>();
    for (const u of units) n.set(pick(u), (n.get(pick(u)) ?? 0) + 1);
    return (u: (typeof units)[number]) => n.get(pick(u)) ?? 0;
  };
  // In the order of their paths, numbers as numbers: case2 before case10.
  units.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  const owns = count((u) => u.own);
  const fulls = count((u) => u.full);
  return units.map((u) => {
    const { key, files: group, zip } = u;
    const name = owns(u) < 2 ? u.own : fulls(u) < 2 ? u.full : u.whole;
    return {
      key,
      name: (name.trim() || group[0]!.file.name).slice(0, maxLength),
      files: group,
      zip,
      size: group.reduce((n, p) => n + p.file.size, 0),
    };
  });
}

/** The name a unit uploads under. */
function uploadName(unit: Pick<UploadUnit, 'name' | 'zip' | 'files'>): string {
  return unit.zip ? `${unit.name.replace(/[\\/]/g, '_')}.zip` : unit.files[0]!.file.name;
}

interface Queued {
  datasetId: string;
  unit: Pick<UploadUnit, 'name' | 'zip' | 'files'>;
}

let tail: Promise<void> = Promise.resolve();

/** Creates a dataset for each unit and puts them on the waiting list.
 *  Resolves once the datasets exist, with the names of the units whose dataset
 *  could not be created; the uploads go on after that, even when the person
 *  leaves the page. */
export async function uploadBatch(
  workspaceId: string,
  units: Pick<UploadUnit, 'name' | 'zip' | 'files'>[],
  settings: BatchSettings,
): Promise<{ notCreated: string[]; error: unknown }> {
  const queued: Queued[] = [];
  const notCreated: string[] = [];
  let error: unknown = null;
  for (const unit of units) {
    try {
      const ds = await createDataset(workspaceId, { name: unit.name });
      useUploadStore.getState().enqueue(ds.id, uploadName(unit));
      queued.push({ datasetId: ds.id, unit });
    } catch (err) {
      notCreated.push(uploadName(unit));
      error ??= err;
    }
  }
  tail = tail.then(() => sendAll(queued, settings));
  return { notCreated, error };
}

/** The file to send for a unit: its file, or a zip of its slices. null when a
 *  file can no longer be read. */
async function fileFor(unit: Queued['unit']): Promise<File | null> {
  if (!unit.zip) {
    const file = unit.files[0]!.file;
    return (await fileReadable(file)) ? file : null;
  }
  try {
    const blob = await storeZip(unit.files.map((p) => ({ path: p.file.name, file: p.file })));
    return new File([blob], uploadName(unit), { type: 'application/zip' });
  } catch {
    return null;
  }
}

async function sendAll(items: Queued[], settings: BatchSettings): Promise<void> {
  const store = useUploadStore.getState;
  const toast = useToastStore.getState().add;
  let sent = 0;
  for (const { datasetId, unit } of items) {
    // Cancelled from the dataset's page, or the session ended.
    if (!store().queued[datasetId]) continue;
    const file = await fileFor(unit);
    // Cancelled while its zip was being made.
    if (!store().queued[datasetId]) continue;
    store().unqueue(datasetId);
    if (!file) {
      useUploadStore.setState((s) => ({ failed: { ...s.failed, [datasetId]: FILE_UNREADABLE } }));
      toast('error', `${uploadName(unit)}: ${FILE_UNREADABLE}`);
      continue;
    }
    // A scan has no resolution or frame rate to choose.
    const scan = isScanName(file.name);
    try {
      await store().send(
        datasetId,
        file,
        scan ? '720p' : settings.quality,
        scan ? null : settings.fps,
        !scan && settings.keepSound !== false,
      );
      sent++;
    } catch (err) {
      if (err instanceof UploadStopped) continue;
      // The browser may send an upload again by itself when a reply is lost, and
      // the server refuses the copy because the first one went in. Nobody else
      // knows this new dataset yet, so a matching file name means it did.
      if (sentAlready(err)) {
        const now = await fetchDataset(datasetId).catch(() => null);
        if (now?.video_filename === storedName(file.name)) {
          store().clearFailure(datasetId);
          sent++;
          continue;
        }
      }
      const fileGone = httpStatus(err) === undefined && !(await fileReadable(file));
      toast(
        'error',
        `${file.name}: ${
          fileGone ? FILE_UNREADABLE : extractErrorMessage(err, 'Upload failed. Please try again.')
        }`,
        { cause: err },
      );
    }
  }
  if (sent > 0)
    toast(
      'success',
      sent === 1
        ? '1 file uploaded, processing started'
        : `${sent} files uploaded, processing started`,
    );
}
