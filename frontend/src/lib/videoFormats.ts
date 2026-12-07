import type { WorkspaceKind } from '@/types';

/**
 * The video files the server takes, by extension. Mirrors ALLOWED_EXTENSIONS
 * in backend/src/routes/media.py: change both together.
 *
 * The picker accepts only these, so an unsupported file (a .m4v, for example)
 * is refused before the quality dialog, not by the server after the upload
 * has started.
 */
const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.mkv', '.avi', '.webm'];

/** CT scans: a DICOM series as a zip, one DICOM file, or a NIfTI file.
 *  Mirrors scan_kind_of in backend/src/services/scan_service.py. */
const SCAN_SUFFIXES = ['.zip', '.dcm', '.nii', '.nii.gz'];

/** For the file picker's accept attribute: videos and scans. */
export const VIDEO_ACCEPT = [...VIDEO_EXTENSIONS, '.zip', '.dcm', '.nii', '.gz'].join(',');

/** The same list, worded for people. */
export const VIDEO_FORMATS_TEXT = 'MP4, MOV, MKV, AVI or WebM';

/** The accepted scan formats, worded for people. */
export const SCAN_FORMATS_TEXT = 'a CT scan (DICOM zip or .dcm, NIfTI .nii or .nii.gz)';

/** Whether a file of this name is a scan the server takes. */
export function isScanName(fileName: string): boolean {
  const name = fileName.toLowerCase();
  return SCAN_SUFFIXES.some((s) => name.endsWith(s));
}

/** Whether the server will take a file of this name, video or scan (it checks
 *  only the extension, in any letter case). */
export function isAcceptedVideoName(fileName: string): boolean {
  if (isScanName(fileName)) return true;
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 && VIDEO_EXTENSIONS.includes(fileName.slice(dot).toLowerCase());
}

/** What a workspace of a kind takes: a CT scans workspace takes scans, a
 *  video one videos (the server refuses the other kind). */
export function acceptFor(kind: WorkspaceKind | undefined): string {
  if (kind === 'ct') return '.zip,.dcm,.nii,.gz';
  if (kind === 'video') return VIDEO_EXTENSIONS.join(',');
  return VIDEO_ACCEPT;
}

/** Why a workspace of a kind will not take a file of this name, or null. */
export function refusalFor(fileName: string, kind: WorkspaceKind | undefined): string | null {
  const scan = isScanName(fileName);
  if (kind === 'ct' && !scan)
    return `${fileName} cannot be uploaded: this is a CT scans workspace. Upload a DICOM zip, a .dcm file or a NIfTI file (.nii or .nii.gz).`;
  if (kind === 'video' && scan)
    return `${fileName} is a CT scan: this is a video workspace. Upload it in a CT scans workspace.`;
  if (!isAcceptedVideoName(fileName))
    return kind === 'video'
      ? `${fileName} cannot be uploaded: Annotate HQ takes ${VIDEO_FORMATS_TEXT} files. Convert the file to one of these first.`
      : `${fileName} cannot be uploaded: Annotate HQ takes ${VIDEO_FORMATS_TEXT} files, or ${SCAN_FORMATS_TEXT}. Convert the file to one of these first.`;
  return null;
}
