import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import FinalSetPanel from './FinalSetPanel';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { useAuthStore } from '../../stores/authStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import type { TrackedObject } from '../../api/tracking';
import { useToastStore } from '../../stores/toastStore';
import type { FinalSet } from '../../api/finalSet';

const finalSet = vi.fn<() => Promise<FinalSet>>();
const buildFinalSet = vi.fn(async () => ({}) as FinalSet);
const claimFinalSet = vi.fn(async () => ({}) as FinalSet);
const updateSample = vi.fn(async () => ({}));

vi.mock('../../api/finalSet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/finalSet')>()),
  fetchFinalSet: () => finalSet(),
  buildFinalSet: () => buildFinalSet(),
  claimFinalSet: () => claimFinalSet(),
}));
vi.mock('../../api/samples', () => ({
  updateSample: (...args: unknown[]) => updateSample(...(args as [])),
}));

const base: FinalSet = {
  rule: 'majority',
  sample_rule: null,
  workspace_rule: 'majority',
  built: false,
  built_at: null,
  built_rule: null,
  stale: false,
  final_shapes: 0,
  final_events: 0,
  final_texts: 0,
  tracked_left: 0,
  holder_id: null,
  holder_name: null,
  annotators: [
    { id: 'ann1', full_name: 'Ann One', annotations: 3 },
    { id: 'ann2', full_name: 'Ann Two', annotations: 2 },
  ],
  short_labels: [],
};

/** A final set built by, and owned by, the signed-in reviewer ("rev"). */
function held(over: Partial<FinalSet> = {}): FinalSet {
  return {
    ...base,
    built: true,
    built_rule: 'majority',
    final_shapes: 3,
    final_events: 1,
    final_texts: 0,
    tracked_left: 0,
    holder_id: 'rev',
    holder_name: 'Rev',
    ...over,
  };
}

function renderPanel(
  sampleStatus = 'review',
  canManage = false,
  onAction = vi.fn(async (run: () => Promise<FinalSet>) => !!(await run())),
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <FinalSetPanel
        sampleId="s1"
        sampleStatus={sampleStatus}
        canManage={canManage}
        onAction={onAction}
      />
    </QueryClientProvider>,
  );
  return onAction;
}

describe('FinalSetPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditorUIStore.setState({ finalShowsRaters: false });
    useAuthStore.setState({ user: { id: 'rev' } as never });
  });

  it('offers to build the final set, saying by which rule and from whose work', async () => {
    finalSet.mockResolvedValue(base);
    buildFinalSet.mockResolvedValue({
      ...held(),
      result: { rule: 'majority', annotators: 2, shapes: 3, events: 1 },
    } as FinalSet);
    const onAction = renderPanel();
    expect(await screen.findByText('Majority')).toBeInTheDocument();
    expect(
      screen.getByText(/keeping what more than half the annotators covered/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Ann One \(3\), Ann Two \(2\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Build the final set' }));
    await waitFor(() => expect(buildFinalSet).toHaveBeenCalled());
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("says when the rule is the sample's own, not the workspace's", async () => {
    finalSet.mockResolvedValue({ ...base, rule: 'intersection', sample_rule: 'intersection' });
    renderPanel();
    expect(
      await screen.findByText(/this sample's own; the workspace uses Majority/),
    ).toBeInTheDocument();
    expect(screen.getByText(/keeping only what every annotator covered/)).toBeInTheDocument();
  });

  it('lets a manager set the rule for this sample, or go back to the workspace’s', async () => {
    finalSet.mockResolvedValue({ ...base, rule: 'union', sample_rule: 'union' });
    renderPanel('review', true);
    const select = await screen.findByRole('combobox', { name: 'Rule for this sample' });
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(updateSample).toHaveBeenCalledWith('s1', { overlap_rule: null }));
    fireEvent.change(select, { target: { value: 'intersection' } });
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Change the rule' }),
    );
    await waitFor(() =>
      expect(updateSample).toHaveBeenCalledWith('s1', { overlap_rule: 'intersection' }),
    );
  });

  it("warns before giving the sample a rule other than the workspace's", async () => {
    finalSet.mockResolvedValue(base);
    renderPanel('review', true);
    const select = await screen.findByRole('combobox', { name: 'Rule for this sample' });
    fireEvent.change(select, { target: { value: 'union' } });
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      `The workspace's rule is "Majority". This sample will be built by "Union" instead.`,
    );
    expect(updateSample).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(updateSample).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'union' } });
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Change the rule' }),
    );
    await waitFor(() => expect(updateSample).toHaveBeenCalledWith('s1', { overlap_rule: 'union' }));
  });

  it('warns before building when an assigned annotator has drawn nothing', async () => {
    finalSet.mockResolvedValue({
      ...base,
      annotators: [
        { id: 'ann1', full_name: 'Ann One', annotations: 3 },
        { id: 'ann2', full_name: 'Ann Two', annotations: 0 },
      ],
    });
    renderPanel();
    expect(
      await screen.findByText(/Ann Two hasn't drawn anything on this sample yet/),
    ).toBeInTheDocument();
  });

  // An annotator with work on the sample but none of a label leaves the
  // intersection empty for it; one who drew nothing at all is named above
  // instead, not again for every label.
  it('says which labels the rule makes null, and why', async () => {
    finalSet.mockResolvedValue({
      ...base,
      rule: 'intersection',
      annotators: [...base.annotators, { id: 'ann3', full_name: 'Ann Three', annotations: 0 }],
      short_labels: [
        { label: 'Liver', drawn_by: 1, missing: ['Ann Two', 'Ann Three'] },
        { label: 'Spleen', drawn_by: 2, missing: ['Ann Three'] },
      ],
    });
    renderPanel();
    expect(
      await screen.findByText(
        'Liver: Ann Two drew none, so the intersection of this label is null.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Spleen:/)).not.toBeInTheDocument();
    expect(screen.getByText(/Ann Three hasn't drawn anything/)).toBeInTheDocument();
  });

  it('once built, shows what it contains and hides the annotators’ work until asked', async () => {
    finalSet.mockResolvedValue(held());
    renderPanel();
    expect(await screen.findByText(/In the final set: 3 shapes, 1 event/)).toBeInTheDocument();
    const toggle = screen.getByRole('checkbox', { name: /Show the annotators' work/ });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(useEditorUIStore.getState().finalShowsRaters).toBe(true);
    expect(screen.getByText(/approve the sample/)).toBeInTheDocument();
  });

  // After a click, the box gives the editor back its keys (E and End).
  it('gives the editor its keys back once "Show the annotators’ work" is clicked', async () => {
    finalSet.mockResolvedValue(held());
    renderPanel();
    const toggle = await screen.findByRole('checkbox', { name: /Show the annotators' work/ });
    toggle.focus();
    fireEvent.click(toggle, { detail: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(useEditorUIStore.getState().finalShowsRaters).toBe(true);
    expect(document.activeElement).not.toBe(toggle);
  });

  // On a CT scan the panel speaks of slice marks, like the rest of the editor.
  it('speaks of slice marks on a CT scan', async () => {
    useScanStore.setState({ isScan: true });
    try {
      finalSet.mockResolvedValue(base);
      buildFinalSet.mockResolvedValue({
        ...held({ final_events: 1 }),
        result: { rule: 'majority', annotators: 2, shapes: 2, events: 1 },
      } as FinalSet);
      renderPanel();
      expect(
        await screen.findByText(
          'Shapes and slice marks are combined, keeping what more than half the annotators covered.',
        ),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Build the final set' }));
      await waitFor(() =>
        expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
          'Final set built (Majority): 2 shapes, 1 slice mark.',
        ),
      );
      finalSet.mockResolvedValue(held({ final_events: 2 }));
      cleanup();
      renderPanel();
      expect(
        await screen.findByText(/In the final set: 3 shapes, 2 slice marks, 0 texts/),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('checkbox', { name: /Show the annotators/ }));
      expect(
        screen.getByText('Their shapes and slice marks show beside the final set.'),
      ).toBeInTheDocument();
    } finally {
      useScanStore.setState({ isScan: false });
    }
  });

  it('is read-only while another reviewer owns it, with a way to take it over', async () => {
    finalSet.mockResolvedValue(held({ holder_id: 'ann9', holder_name: 'Other Rev' }));
    const onAction = renderPanel();
    expect(await screen.findByText(/Other Rev has the final set/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rebuild/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Take it over' }));
    await waitFor(() => expect(claimFinalSet).toHaveBeenCalled());
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('is fixed once the sample is approved', async () => {
    finalSet.mockResolvedValue(held());
    renderPanel('approved');
    expect(await screen.findByText(/approved, so its final set is fixed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rebuild/ })).toBeDisabled();
  });

  it('says when it is out of date', async () => {
    finalSet.mockResolvedValue(held({ stale: true }));
    renderPanel();
    expect(await screen.findByText(/work changed after it was built/)).toBeInTheDocument();
  });

  it('names in quotes the rule that built it and the rule now', async () => {
    // A change of rule does not mark the set out of date.
    finalSet.mockResolvedValue(held({ rule: 'union', built_rule: 'majority', stale: false }));
    renderPanel();
    expect(
      await screen.findByText(
        'Built by "Majority". The rule is now "Union": build it again to use it.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/can be approved as it is/)).not.toBeInTheDocument();
    expect(screen.queryByText(/can't be approved/)).toBeNull();
  });

  it('says that building again removes the objects tracked in the final set', async () => {
    finalSet.mockResolvedValue(held());
    useTrackingStore.setState({ objects: [{ id: 'f1', is_final: true } as TrackedObject] });
    try {
      renderPanel();
      fireEvent.click(await screen.findByRole('button', { name: /Rebuild/ }));
      const dialog = await screen.findByRole('dialog');
      await waitFor(() =>
        expect(dialog).toHaveTextContent(
          /Your edits to it are replaced\. The objects tracked in it are removed\./,
        ),
      );
    } finally {
      useTrackingStore.getState().reset();
    }
  });

  // A manager may change the workspace's rule after this tab loaded the set,
  // so the Rebuild confirm names the rule the build will use.
  it('asks the server for the rule again as the Rebuild confirm opens', async () => {
    finalSet.mockResolvedValueOnce(held()).mockResolvedValue(held({ rule: 'union' }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Rebuild/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() =>
      expect(dialog).toHaveTextContent(/by "Union"\. Your edits to it are replaced/),
    );
    expect(finalSet).toHaveBeenCalledTimes(2);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rebuild' }));
    await waitFor(() => expect(buildFinalSet).toHaveBeenCalled());
  });

  it('disables the confirm while it checks the rule', async () => {
    let answer: (f: FinalSet) => void = () => {};
    finalSet
      .mockResolvedValueOnce(held())
      .mockImplementation(() => new Promise<FinalSet>((resolve) => (answer = resolve)));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Rebuild/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Checking which rule the final set is built by');
    expect(within(dialog).getByRole('button', { name: 'Rebuild' })).toBeDisabled();
    answer(held());
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Rebuild' })).toBeEnabled(),
    );
    expect(dialog).toHaveTextContent(/by "Majority"/);
  });

  it('says why a built set is empty, naming the rule', async () => {
    finalSet.mockResolvedValue(
      held({ rule: 'intersection', built_rule: 'intersection', final_shapes: 0, final_events: 0 }),
    );
    renderPanel();
    expect(
      await screen.findByText(/nothing the annotators drew reached its threshold/i),
    ).toHaveTextContent(/Intersection keeps only what every annotator covered/);
  });

  it('offers to try again when it cannot be loaded', async () => {
    finalSet.mockRejectedValue(new Error('down'));
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  // A failed refresh (for example a Rebuild while offline) keeps the set on
  // show, and the panel fetches again once the network is back.
  it('keeps the set on show when a refresh fails, and asks again once back online', async () => {
    finalSet.mockResolvedValueOnce(held());
    const onAction = vi.fn(async (run: () => Promise<FinalSet>) => {
      await run().catch(() => {});
      return false;
    });
    buildFinalSet.mockRejectedValueOnce(new Error('Network Error'));
    renderPanel('review', false, onAction);
    expect(await screen.findByText(/In the final set: 3 shapes/)).toBeInTheDocument();
    finalSet.mockRejectedValue(new Error('Network Error'));
    fireEvent.click(screen.getByRole('button', { name: /Rebuild/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Rebuild' })).toBeEnabled(),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rebuild' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      await screen.findByText(/could not be refreshed, so what is shown here may be out of date/),
    ).toBeInTheDocument();
    expect(screen.getByText(/In the final set: 3 shapes/)).toBeInTheDocument();
    finalSet.mockResolvedValue(held({ final_shapes: 5 }));
    window.dispatchEvent(new Event('online'));
    expect(await screen.findByText(/In the final set: 5 shapes/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be refreshed/)).not.toBeInTheDocument();
  });
});
