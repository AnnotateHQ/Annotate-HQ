import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Modal from '@/components/ui/Modal';
import { describeTrainedModel } from '../../api/ai';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { yoloModelsKey } from '../../lib/yoloTraining';

/** The model whose description is edited. */
interface Described {
  model_id: string;
  name: string;
  description?: string | null;
}

interface Props {
  workspaceId: string;
  kind: 'sam2' | 'detector';
  /** Null while the dialog is closed. */
  model: Described | null;
  onClose: () => void;
}

/** Edits a model's description (managers only). An emptied description is removed. */
export default function ModelDescriptionDialog({ model, ...rest }: Props) {
  if (!model) return null;
  // Keyed by the model, so the box starts from that model's description.
  return <DescriptionForm key={model.model_id} model={model} {...rest} />;
}

function DescriptionForm({
  workspaceId,
  kind,
  model,
  onClose,
}: Omit<Props, 'model'> & { model: Described }) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const before = model.description ?? '';
  const [text, setText] = useState(before);
  const changed = text.trim() !== before.trim();

  const save = useMutation({
    mutationFn: () => describeTrainedModel(kind, model.model_id, workspaceId, text.trim()),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: kind === 'sam2' ? ['finetune-models', workspaceId] : yoloModelsKey(workspaceId),
      });
      toast('success', 'Description saved');
      onClose();
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'The description could not be saved'), {
        cause: err,
      }),
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Edit description"
      subtitle={model.name}
      width="max-w-sm"
      // Opened from the editor too, whose shortcuts treat Escape as cancelling the tool.
      captureEscape
      onSubmit={() => changed && !save.isPending && save.mutate()}
      footer={
        <>
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-primary"
            disabled={!changed || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="field-stack">
        <label className="field-label" htmlFor={`${model.model_id}-description`}>
          Description
        </label>
        <input
          id={`${model.model_id}-description`}
          className="input"
          value={text}
          maxLength={MAX_LENGTH.modelDescription}
          onChange={(e) => setText(e.target.value)}
          placeholder="Brief description of this model"
        />
      </div>
    </Modal>
  );
}
