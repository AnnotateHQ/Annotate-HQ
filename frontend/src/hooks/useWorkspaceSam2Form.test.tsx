import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Label } from '../api/labels';
import type { SampleFrames } from '../lib/finetuneCapture';
import { useWorkspaceSam2Form } from './useWorkspaceSam2Form';

const capture = vi.hoisted(() => ({ samples: vi.fn(), unlock: vi.fn() }));
vi.mock('../lib/finetuneCapture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/finetuneCapture')>()),
  fetchLabelSamples: capture.samples,
  unlockPlayback: capture.unlock,
}));
vi.mock('./useWorkspaceKind', () => ({ useWorkspaceKind: () => 'video' }));

const label = { id: 'l1', name: 'Artery', color: '#f00', label_type: 'shape' } as Label;

function sampleOf(name: string, frames: number): SampleFrames {
  const framesByNumber: SampleFrames['framesByNumber'] = new Map();
  for (let f = 0; f < frames; f++) framesByNumber.set(f * 10, new Map([['u:g1', [[[0, 0]]]]]));
  return {
    sampleId: `s-${name}`,
    sampleName: `Sample ${name}`,
    datasetId: `d-${name}`,
    datasetName: name,
    fps: 30,
    framesByNumber,
    exampleCount: frames,
    sourceTag: 'final set',
    provenance: 'final set',
    note: null,
    pending: false,
  };
}

describe('useWorkspaceSam2Form', () => {
  it('plays the silent clip when Start is clicked, before the run begins', async () => {
    capture.samples.mockResolvedValue({ samples: [sampleOf('A', 3)], people: [] });
    const order: string[] = [];
    capture.unlock.mockImplementation(() => order.push('clip'));
    const training = {
      run: vi.fn(async () => {
        order.push('run');
      }),
    } as unknown as Parameters<typeof useWorkspaceSam2Form>[0]['training'];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useWorkspaceSam2Form({
          workspaceId: 'w1',
          shapeLabels: [label],
          open: true,
          active: true,
          training,
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.canStart).toBe(true));
    act(() => result.current.start());
    // The clip is played on the click itself, while the page is on screen.
    expect(order).toEqual(['clip', 'run']);
  });
});
