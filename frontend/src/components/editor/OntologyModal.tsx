import { useState } from 'react';
import { Tag, ChevronDown, ChevronRight } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import type { Label } from '../../api/labels';

interface OntologyModalProps {
  labels: Label[];
  datasetName?: string;
  onClose: () => void;
}

function LabelRow({ label }: { label: Label }) {
  const [open, setOpen] = useState(false);
  const hasDescription = !!label.description?.trim();
  return (
    <div className="rounded-lg border border-transparent hover:border-gray-200 dark:hover:border-slate-600 hover:bg-gray-50 dark:hover:bg-gray-700">
      <button
        type="button"
        onClick={() => hasDescription && setOpen((o) => !o)}
        className={`w-full flex items-center gap-2 py-2 px-3 text-left ${hasDescription ? 'cursor-pointer' : 'cursor-default'}`}
        title={hasDescription ? 'Click to read the full description' : undefined}
      >
        <div className="w-4 h-4 rounded-sm shrink-0" style={{ backgroundColor: label.color }} />
        <span className="text-sm text-gray-800 dark:text-gray-100 font-medium flex-1">
          {label.name}
        </span>
        {hasDescription ? (
          <span className="flex items-center gap-1 text-[0.6875rem] text-brand-600 dark:text-brand-200">
            {open ? 'Hide' : 'Description'}
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        ) : (
          <span className="text-[0.6875rem] text-gray-300 dark:text-gray-500 italic">
            no description
          </span>
        )}
      </button>
      {open && hasDescription && (
        <p className="px-3 pb-3 pl-9 text-xs leading-relaxed text-gray-600 dark:text-gray-300 whitespace-pre-wrap break-words">
          {label.description}
        </p>
      )}
    </div>
  );
}

export default function OntologyModal({ labels, datasetName, onClose }: OntologyModalProps) {
  const shapeLabels = labels.filter((l) => l.label_type === 'shape');
  const eventLabels = labels.filter((l) => l.label_type === 'event');
  const textLabels = labels.filter((l) => l.label_type === 'text');

  return (
    <Modal
      open
      onClose={onClose}
      title="Ontology"
      subtitle={datasetName}
      width="max-w-md"
      captureEscape
      footer={
        <div className="flex w-full items-center justify-between text-sm text-gray-600 dark:text-gray-300">
          <span>Total labels: {labels.length}</span>
          <button
            onClick={onClose}
            className="px-4 py-2 bg-brand-600 dark:bg-brand-500 text-white rounded-lg hover:bg-brand-700 dark:hover:bg-brand-400 transition-colors font-medium"
          >
            Close
          </button>
        </div>
      }
    >
      {labels.length === 0 ? (
        <div className="text-center py-8 text-gray-500 dark:text-gray-400">
          <Tag className="w-12 h-12 mx-auto mb-3 opacity-50" />
          <p>No labels defined</p>
        </div>
      ) : (
        <div className="space-y-4">
          {shapeLabels.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                Shape Labels
              </h3>
              <div className="space-y-0.5">
                {shapeLabels.map((label) => (
                  <LabelRow key={label.id} label={label} />
                ))}
              </div>
            </div>
          )}
          {eventLabels.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                Event Labels
              </h3>
              <div className="space-y-0.5">
                {eventLabels.map((label) => (
                  <LabelRow key={label.id} label={label} />
                ))}
              </div>
            </div>
          )}
          {textLabels.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                Text Labels
              </h3>
              <div className="space-y-0.5">
                {textLabels.map((label) => (
                  <LabelRow key={label.id} label={label} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
