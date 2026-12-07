import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { FinetuneModel, ModelChoice } from '../api/ai';
import type { Label } from '../api/labels';

let models: FinetuneModel[] = [];
let labels: Label[] = [];
let choice: ModelChoice = { all: null, labels: {}, sizes: {} };
vi.mock('../api/ai', () => ({
  listFinetuneModels: vi.fn(async () => models),
  getModelChoice: vi.fn(async () => choice),
}));
vi.mock('../api/labels', () => ({ fetchLabels: vi.fn(async () => labels) }));

import { useFinetuneSync, forgetMissingPairing, forgetDeletedModel } from './useFinetuneSync';
import { useEditorUIStore } from '../stores/editor';
import { testQueryClient } from '../test/render';

const label = (id: string, name: string) => ({ id, name, label_type: 'shape' }) as Label;
const model = (model_id: string, extra: Partial<FinetuneModel>): FinetuneModel => ({
  model_id,
  name: `Model ${model_id}`,
  active: true,
  ...extra,
});

function sync() {
  const qc = testQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return renderHook(() => useFinetuneSync('ws1'), { wrapper });
}

describe('the model each label uses', () => {
  beforeEach(() =>
    useEditorUIStore.setState({ finetuneModelByLabel: { stale: { id: 'x', name: 'x' } } }),
  );

  it('uses the model for every label, unless the label chose its own or plain SAM2', async () => {
    labels = [label('liver', 'Liver'), label('tool', 'Tool'), label('fat', 'Fat')];
    models = [model('all', {}), model('m-liver', { label_id: 'liver' })];
    choice = { all: 'all', labels: { liver: 'm-liver', tool: null }, sizes: {} };
    sync();
    await waitFor(() =>
      expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({
        liver: { id: 'm-liver', name: 'Model m-liver' },
        fat: { id: 'all', name: 'Model all' },
      }),
    );
  });

  it('leaves out a label whose model is not listed, and labels that are not shapes', async () => {
    labels = [label('car', 'Car'), { ...label('stop', 'Stop'), label_type: 'event' }];
    models = [model('m1', {})];
    choice = { all: 'm1', labels: { car: 'gone' }, sizes: {} };
    sync();
    await waitFor(() => expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({}));
  });

  it('keeps the size of plain SAM2 a label has of its own', async () => {
    labels = [label('liver', 'Liver'), label('tool', 'Tool'), label('fat', 'Fat')];
    models = [model('all', {})];
    // A size for a label on a model is not its size.
    choice = {
      all: 'all',
      labels: { liver: null, tool: null, fat: 'all' },
      sizes: { liver: 'small', fat: 'small' },
    };
    sync();
    await waitFor(() =>
      expect(useEditorUIStore.getState().baseSizeByLabel).toEqual({ liver: 'small' }),
    );
    expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({
      fat: { id: 'all', name: 'Model all' },
    });
  });

  it('follows a renamed label by its id', async () => {
    labels = [label('car-1', 'Vehicle')];
    models = [model('m1', { label_id: 'car-1', label_name: 'Car' })];
    choice = { all: null, labels: { 'car-1': 'm1' }, sizes: {} };
    sync();
    await waitFor(() =>
      expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({
        'car-1': { id: 'm1', name: 'Model m1' },
      }),
    );
  });
});

describe('a paired model found to be gone', () => {
  beforeEach(() =>
    useEditorUIStore.setState({
      finetuneModelByLabel: { a: { id: 'm1', name: 'One' }, b: { id: 'm2', name: 'Two' } },
    }),
  );

  it('loses its label at once, the other pairings kept', () => {
    forgetMissingPairing('a');
    expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({
      b: { id: 'm2', name: 'Two' },
    });
  });

  it('deleted on this page, is removed from every label', () => {
    forgetDeletedModel('m2');
    expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({
      a: { id: 'm1', name: 'One' },
    });
  });
});
