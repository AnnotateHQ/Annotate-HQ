import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import EditorBanners from './EditorBanners';
import type { Sample } from '@/types';
import type { VideoState } from '../hooks/useVideoState';

const VIDEO = {
  processing: false,
  retiming: false,
  failed: false,
  failedLock: false,
  failedText: '',
} as unknown as VideoState;

function renderBanners(over: Partial<Parameters<typeof EditorBanners>[0]> = {}) {
  render(
    <EditorBanners
      sample={{ id: 's1', status: 'in_progress' } as Sample}
      video={VIDEO}
      videoChange={null}
      unsavedWork={false}
      onReloadForNewVideo={vi.fn()}
      sampleGone={false}
      accessLost={false}
      sentBack={null}
      openIssueCount={0}
      onShowIssues={vi.fn()}
      reviewLocked={false}
      mayReopenReview={false}
      saveError={null}
      staleSave={null}
      loading={null}
      {...over}
    />,
  );
}

describe('the strip of a failed save', () => {
  // In the header the reason was cut to "The…", with the rest in a tooltip.
  it('tells the reason in full, as an alert', () => {
    const error = 'The server could not be reached. Check your connection, then try again.';
    renderBanners({ saveError: error });
    expect(screen.getByRole('alert')).toHaveTextContent(error);
  });

  it('is left to the stale save strip, which says it all', () => {
    renderBanners({
      saveError: 'Not saved: these annotations were changed elsewhere since this page loaded them.',
      staleSave: {
        storedBeforeStale: null,
        lastSaveUncertain: false,
        disabled: false,
        onLoadNewer: vi.fn(),
        onSaveMine: vi.fn(),
      },
    });
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/changed in another tab/);
  });

  it('shows nothing while no save has failed', () => {
    renderBanners();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('the strip of a read-only sample', () => {
  it('tells an annotator that a reviewer can send it back', () => {
    renderBanners({ sample: { id: 's1', status: 'approved' } as Sample, reviewLocked: true });
    expect(
      screen.getByText(/This sample is approved, so it is read-only for you. A reviewer can send/),
    ).toBeInTheDocument();
  });

  it('tells a reviewer of an approved sample how to change it', () => {
    renderBanners({
      sample: { id: 's1', status: 'approved' } as Sample,
      reviewLocked: true,
      mayReopenReview: true,
    });
    expect(
      screen.getByText(
        'This sample is approved, so it is read-only. To change it, use Re-open Review in the Sample panel.',
      ),
    ).toBeInTheDocument();
  });
});
