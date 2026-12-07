import { describe, it, expect } from 'vitest';
import { KIND_NAMES, kindOf } from './workspaceKind';
import { acceptFor, refusalFor } from './videoFormats';

describe('what a workspace is for', () => {
  it('is named for people, and a workspace with no kind is a video one', () => {
    expect(KIND_NAMES).toEqual({ video: 'Video', ct: 'CT scans' });
    expect(kindOf({ kind: 'ct' })).toBe('ct');
    expect(kindOf({})).toBe('video');
  });
});

describe('the files a workspace takes', () => {
  it('are scans in a CT scans workspace and videos in a video one', () => {
    expect(acceptFor('ct')).toBe('.zip,.dcm,.nii,.gz');
    expect(acceptFor('video')).toBe('.mp4,.mov,.mkv,.avi,.webm');
    expect(acceptFor(undefined)).toBe('.mp4,.mov,.mkv,.avi,.webm,.zip,.dcm,.nii,.gz');
  });

  it('refuses a file of the other kind, saying why', () => {
    expect(refusalFor('case.mp4', 'ct')).toMatch(/this is a CT scans workspace/);
    expect(refusalFor('chest.nii.gz', 'video')).toMatch(/is a CT scan: this is a video workspace/);
    expect(refusalFor('clip.m4v', 'video')).toMatch(/takes MP4, MOV, MKV, AVI or WebM files\./);
    expect(refusalFor('chest.nii.gz', 'ct')).toBeNull();
    expect(refusalFor('series.zip', 'ct')).toBeNull();
    expect(refusalFor('case.mp4', 'video')).toBeNull();
    expect(refusalFor('case.mp4', undefined)).toBeNull();
    expect(refusalFor('chest.nii.gz', undefined)).toBeNull();
  });
});
