import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import TrainingCurves from './TrainingCurves';
import { HELD_BACK_COLOR, TRAINING_COLOR } from '../../lib/trainingCurves';

const charts = [
  {
    title: 'Loss (lower is better)',
    series: [
      { key: 'train_loss', name: 'Training frames', color: TRAINING_COLOR },
      { key: 'val_loss', name: 'Frames kept aside', color: HELD_BACK_COLOR },
    ],
  },
  {
    title: 'Accuracy, IoU (higher is better)',
    series: [
      { key: 'train_iou', name: 'Training frames', color: TRAINING_COLOR },
      { key: 'val_iou', name: 'Frames kept aside', color: HELD_BACK_COLOR },
    ],
  },
];
const rows = [
  { epoch: 1, train_loss: 0.9, val_loss: 0.95, train_iou: 0.5, val_iou: 0.48 },
  { epoch: 2, train_loss: 0.7, val_loss: 0.8, train_iou: 0.6, val_iou: 0.55 },
];

describe('TrainingCurves', () => {
  it('renders nothing without an epoch', () => {
    const { container } = render(<TrainingCurves rows={[]} charts={charts} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('has one legend for both charts, the kept epoch and the stopping note', () => {
    render(
      <TrainingCurves
        rows={rows}
        charts={charts}
        keptEpoch={2}
        keptLabel="Best so far"
        note="It stops after 5 epochs without gain on the frames kept aside."
      />,
    );
    const figure = screen.getByRole('figure', { name: 'Training curves' });
    expect(figure).toHaveTextContent('Training frames');
    expect(figure).toHaveTextContent('Frames kept aside');
    expect(screen.getAllByText('Training frames')).toHaveLength(1);
    expect(screen.getByText('Best so far: epoch 2')).toBeInTheDocument();
    expect(screen.getByText('Loss (lower is better)')).toBeInTheDocument();
    expect(screen.getByText('Accuracy, IoU (higher is better)')).toBeInTheDocument();
    expect(
      screen.getByText('It stops after 5 epochs without gain on the frames kept aside.'),
    ).toBeInTheDocument();
  });

  it('leaves out the kept marker when there is none', () => {
    render(<TrainingCurves rows={rows} charts={charts} keptEpoch={null} />);
    expect(screen.queryByText(/epoch \d/)).not.toBeInTheDocument();
  });
});
