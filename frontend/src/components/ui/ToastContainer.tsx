import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import { useToastStore } from '@/stores/toastStore';

const TOAST_STYLES = {
  success: 'toast-success',
  error: 'toast-error',
  warning: 'toast-error opacity-90',
  info: 'toast-info',
} as const;

const TOAST_ICONS = {
  success: <CheckCircle2 size={15} className="mt-0.5 flex-shrink-0" />,
  error: <AlertCircle size={15} className="mt-0.5 flex-shrink-0" />,
  warning: <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />,
  info: <Info size={15} className="mt-0.5 flex-shrink-0" />,
} as const;

type Toast = ReturnType<typeof useToastStore.getState>['toasts'][number];

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  return (
    <div className={TOAST_STYLES[toast.type]}>
      {TOAST_ICONS[toast.type]}
      <span className="min-w-0 flex-1">{toast.message}</span>
      <button
        onClick={onDismiss}
        aria-label="Dismiss"
        className="p-0.5 opacity-60 hover:opacity-100 transition-opacity"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * The toasts, stacked in one corner and no wider than the screen allows, so a
 * long one never runs off the left edge of a narrow window.
 *
 * Two live regions are always present, because a region added together with its
 * first message is often not read out. Errors interrupt a screen reader; the
 * rest wait for a pause.
 */
export default function ToastContainer() {
  const { toasts, remove } = useToastStore();
  const errors = toasts.filter((t) => t.type === 'error');
  const others = toasts.filter((t) => t.type !== 'error');

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-[min(24rem,calc(100vw-2rem))] flex-col items-end">
      <div role="status" aria-live="polite" className="flex w-full flex-col items-end gap-2">
        {others.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={() => remove(t.id)} />
        ))}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        className={`flex w-full flex-col items-end gap-2 ${others.length > 0 && errors.length > 0 ? 'mt-2' : ''}`}
      >
        {errors.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={() => remove(t.id)} />
        ))}
      </div>
    </div>
  );
}
