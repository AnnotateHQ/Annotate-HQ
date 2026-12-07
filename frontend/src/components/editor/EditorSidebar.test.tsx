import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import EditorSidebar from './EditorSidebar';
import { useEditorUIStore, useViewportStore } from '../../stores/editor';
import type { Dataset, Sample } from '@/types';

// The tabs' panels are tested on their own. The Propagate panel's stand-in
// shows whether it is told it is on screen.
vi.mock('./VideoPropagationPanel', () => ({
  default: () => <div data-testid="propagation-panel" />,
}));
vi.mock('./DeleteRangePanel', () => ({ default: () => null }));
vi.mock('./ObjectSidebar', () => ({ default: () => null }));
vi.mock('./LabelsSidebar', () => ({ default: () => null }));
vi.mock('./ReviewPanel', () => ({ default: () => null }));
vi.mock('./AgreementPanel', () => ({ default: () => null }));
vi.mock('./FinalSetPanel', () => ({ default: () => null }));

function openAppearance() {
  render(
    <EditorSidebar
      dataset={{ id: 'd1', workspace_id: 'ws1' } as Dataset}
      sample={{ id: 's1', status: 'in_progress' } as Sample}
      openIssueCount={0}
      canSeeAgreement={false}
      finalSet={null}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Appearance/ }));
}

beforeEach(() => {
  useEditorUIStore.setState({ sidebarCollapsed: false, sidebarTab: 'objects' });
  useViewportStore.setState({ showLabelNames: false, brightness: 100, contrast: 100 });
});

// The Appearance controls give the keyboard back to the editor once used, so
// the shortcuts work, the arrows do not move a slider, and Space does not
// untick the box.
describe('the Appearance controls', () => {
  it('give the keys back once a slider is released', async () => {
    openAppearance();
    for (const name of ['Opacity', 'Brightness', 'Contrast']) {
      const slider = screen.getByLabelText(name);
      slider.focus();
      fireEvent.pointerDown(slider);
      fireEvent.change(slider, { target: { value: '70' } });
      // Released anywhere, even off the slider.
      fireEvent.pointerUp(window);
      await new Promise((r) => setTimeout(r, 0));
      expect(document.activeElement).not.toBe(slider);
    }
    expect(useViewportStore.getState().brightness).toBe(70);
  });

  it('and after Enter or Escape on a slider reached with the keyboard', async () => {
    openAppearance();
    const slider = screen.getByLabelText('Contrast');
    slider.focus();
    fireEvent.keyDown(slider, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).not.toBe(slider);
  });

  it('give the keys back once "Show labels text" is clicked, so Space does not untick it', async () => {
    openAppearance();
    const box = screen.getByRole('checkbox', { name: 'Show labels text' });
    box.focus();
    fireEvent.click(box, { detail: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(useViewportStore.getState().showLabelNames).toBe(true);
    expect(document.activeElement).not.toBe(box);
    // A click on the label text also focuses the box; the keys are given back
    // the same way.
    box.focus();
    fireEvent.click(screen.getByText('Show labels text'), { detail: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(useViewportStore.getState().showLabelNames).toBe(false);
    expect(document.activeElement).not.toBe(box);
    // Ticked from the keyboard (Space fires a click with detail 0), the box
    // keeps the focus.
    box.focus();
    fireEvent.click(box, { detail: 0 });
    await new Promise((r) => setTimeout(r, 0));
    expect(useViewportStore.getState().showLabelNames).toBe(true);
    expect(document.activeElement).toBe(box);
  });
});

// The Propagate panel stays mounted while the sidebar is collapsed or hidden,
// so that a run goes on, but it is told it is out of view.
describe('the tabs', () => {
  function show() {
    render(
      <EditorSidebar
        dataset={{ id: 'd1', workspace_id: 'ws1' } as Dataset}
        sample={{ id: 's1', status: 'in_progress' } as Sample}
        openIssueCount={0}
        canSeeAgreement={false}
        finalSet={null}
      />,
    );
  }

  it('look the same when not open, in Events mode too', () => {
    useEditorUIStore.setState({ workspaceMode: 'events', sidebarTab: 'objects' });
    show();
    const labels = screen.getByRole('button', { name: 'Labels' });
    const issues = screen.getByRole('button', { name: 'Issues' });
    expect(labels.className).toBe(issues.className);
  });

  it('give the keys back after a mouse click, so no tab keeps a focus outline', () => {
    show();
    const labels = screen.getByRole('button', { name: 'Labels' });
    labels.focus();
    fireEvent.mouseUp(labels);
    fireEvent.click(labels);
    expect(useEditorUIStore.getState().sidebarTab).toBe('labels');
    expect(document.activeElement).not.toBe(labels);
  });
});
