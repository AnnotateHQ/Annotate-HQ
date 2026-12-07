import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import {
  FrameLoadingOverlay,
  AccessLostBanner,
  EditorLoadProblem,
  SentBackBanner,
  VideoReplacedBanner,
} from './EditorNotices';

const notice = { at: '2026-10-10T14:05:00Z', byName: 'Rita' };

describe('SentBackBanner', () => {
  it('says who sent it back, how many issues are open, and leads to them', () => {
    const onShowIssues = vi.fn();
    render(<SentBackBanner notice={notice} openIssues={2} onShowIssues={onShowIssues} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      /^Sent back for changes by Rita on .+\. Open issues: 2\./,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show the issues' }));
    expect(onShowIssues).toHaveBeenCalled();
  });

  it('says so when no issue was left', () => {
    render(<SentBackBanner notice={notice} openIssues={0} onShowIssues={() => {}} />);
    expect(screen.getByRole('status')).toHaveTextContent(/No open issues were left on it/);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('AccessLostBanner', () => {
  it('says the access is gone and that the unsaved work stays', () => {
    render(<AccessLostBanner />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You no longer have access to this sample (you were unassigned or your role changed). Your unsaved changes stay on this page; ask a manager to restore your access, then save.',
    );
  });
});

describe('VideoReplacedBanner', () => {
  it('says the video was replaced and offers the reload', () => {
    const onReload = vi.fn();
    render(<VideoReplacedBanner change="replaced" unsaved={false} onReload={onReload} />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      "This sample's video was replaced since this page loaded it.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalled();
  });

  // The banner mentions unsaved shapes only when there are some.
  it.each([
    [
      'replaced',
      "This sample's video was replaced since this page loaded it. Reload to work on the new video.",
      "This sample's video was replaced since this page loaded it. Your unsaved shapes were drawn on the old video and cannot be saved onto the new one. Reload to work on the new video.",
    ],
    [
      'retimed',
      "This dataset's video was re-timed to another frame rate since this page loaded it. Reload to work on the new frames.",
      "This dataset's video was re-timed to another frame rate since this page loaded it. Your unsaved shapes were drawn on the old frames and cannot be saved onto the new ones. Reload to work on the new frames.",
    ],
    [
      'arrived',
      'A video was uploaded to this dataset after this page opened. Reload to work on the video.',
      'A video was uploaded to this dataset after this page opened. Your unsaved shapes were drawn with no picture under them and cannot be saved onto it. Reload to work on the video.',
    ],
  ] as const)('speaks of shapes only when some are unsaved (%s)', (change, clean, unsaved) => {
    const { rerender } = render(
      <VideoReplacedBanner change={change} unsaved={false} onReload={() => {}} />,
    );
    expect(screen.getByRole('alert').querySelector('span')?.textContent).toBe(clean);
    rerender(<VideoReplacedBanner change={change} unsaved onReload={() => {}} />);
    expect(screen.getByRole('alert').querySelector('span')?.textContent).toBe(unsaved);
  });
});

/** Each error page says what went wrong and offers a way out; only a 404 calls
 *  the sample missing. */
describe('EditorLoadProblem', () => {
  const renderProblem = (props: Parameters<typeof EditorLoadProblem>[0]) =>
    render(
      <MemoryRouter>
        <EditorLoadProblem {...props} />
      </MemoryRouter>,
    );

  it('calls the sample missing only for a 404, with a way back', () => {
    renderProblem({ problem: 'not-found', onRetry: () => {} });
    expect(screen.getByText('Sample not found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to My Assignments' })).toHaveAttribute(
      'href',
      '/assignments',
    );
  });

  it('says the server could not be reached, and offers Retry', () => {
    const onRetry = vi.fn();
    renderProblem({ problem: 'unreachable', onRetry });
    expect(screen.getByText('The server could not be reached')).toBeInTheDocument();
    expect(screen.queryByText('Sample not found')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('leads back to the dataset when it is known', () => {
    renderProblem({
      problem: 'forbidden',
      onRetry: () => {},
      datasetHref: '/org/o/ws/w/ds/d',
    });
    expect(screen.getByText("You're not assigned to this sample")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the dataset' })).toHaveAttribute(
      'href',
      '/org/o/ws/w/ds/d',
    );
  });

  it('disables Retry while a retry is in progress', () => {
    renderProblem({ problem: 'failed', onRetry: () => {}, retrying: true });
    expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled();
  });
});

describe('FrameLoadingOverlay', () => {
  it('tells the user to reload once the stream stopped for good', () => {
    render(<FrameLoadingOverlay frame={3} stuck={false} failed />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'The video stopped playing. Save your work, then reload the page.',
    );
  });
});
