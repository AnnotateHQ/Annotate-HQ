import { describe, it, expect } from 'vitest';
import { VIDEO_ACCEPT, isAcceptedVideoName, isScanName } from './videoFormats';

describe('the accepted video formats', () => {
  it('are the server list, in any case', () => {
    for (const name of ['a.mp4', 'b.MOV', 'c.mkv', 'd.Avi', 'e.webm', 'my.clip.v2.mp4']) {
      expect(isAcceptedVideoName(name)).toBe(true);
    }
  });

  it('refuse the rest, even other video types', () => {
    for (const name of [
      'a.m4v',
      'b.wmv',
      'c.flv',
      'd.mpg',
      'e.ts',
      'noextension',
      'mp4',
      'a.mp4.txt',
      'archive.tar.gz',
    ]) {
      expect(isAcceptedVideoName(name)).toBe(false);
    }
  });

  it('take CT scans: a DICOM zip or file, or a NIfTI file', () => {
    for (const name of ['chest.zip', 'IM0001.DCM', 'ct.nii', 'CT Head.nii.gz']) {
      expect(isScanName(name)).toBe(true);
      expect(isAcceptedVideoName(name)).toBe(true);
    }
    for (const name of ['clip.mp4', 'archive.tar.gz', 'notes.gz']) {
      expect(isScanName(name)).toBe(false);
    }
  });

  it('give the picker the same list', () => {
    expect(VIDEO_ACCEPT).toBe('.mp4,.mov,.mkv,.avi,.webm,.zip,.dcm,.nii,.gz');
  });
});
