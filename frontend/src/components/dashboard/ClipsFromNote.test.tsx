import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ClipsFromNote from './ClipsFromNote';

describe('ClipsFromNote', () => {
  it('names the one video the clips come from, with the reason on hover', () => {
    render(<ClipsFromNote from={[{ id: 'a', name: 'Case A' }]} />);
    expect(screen.getByText('Clips from Case A')).toHaveAttribute(
      'title',
      'Same pictures as in Case A: kept on the same side as it in training and validation.',
    );
  });

  it('counts the videos when there are several, and names them on hover', () => {
    render(
      <ClipsFromNote
        from={[
          { id: 'a', name: 'Case A' },
          { id: 'b', name: 'Case B' },
        ]}
      />,
    );
    expect(screen.getByText('Clips from 2 videos')).toHaveAttribute(
      'title',
      'Same pictures as in Case A and Case B: kept on the same side as them in training and validation.',
    );
  });

  it('shows nothing for a video that is not joined from clips', () => {
    const { container } = render(<ClipsFromNote from={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
