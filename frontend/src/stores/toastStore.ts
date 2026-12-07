import { create } from 'zustand';
import { errorCode, isSessionRefusal } from '@/lib/apiErrors';
import { useAuthStore } from '@/stores/authStore';

interface Toast {
  id: number;
  type: 'success' | 'error' | 'warning' | 'info';
  message: string;
  /** An error raised while the session was down, or about the session
   *  ending. Set in `add` below; sessionEffects.ts removes these toasts once
   *  the user signs in again. */
  fromEndedSession?: true;
  /** The code of the error the toast reports (lib/errorCodes.ts), so that the
   *  app can find the toast by what it is about, never by its words. */
  code?: string;
}

/** What a toast is about, given to `add`. */
interface ToastAbout {
  /** The error the toast reports: its code and whether the session refused
   *  it are kept with the toast. */
  cause?: unknown;
  /** The toast is about the session not being renewed. */
  aboutSession?: boolean;
}

let nextId = 1;

interface ToastState {
  toasts: Toast[];
  /** Shows a toast and returns its id, which `remove` takes to dismiss it early. */
  add: (type: Toast['type'], message: string, about?: ToastAbout) => number;
  remove: (id: number) => void;
}

/** Each toast's expiry timer, so that showing the same toast again restarts it. */
const expiry = new Map<number, ReturnType<typeof setTimeout>>();

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  add: (type, message, about = {}) => {
    const duration = type === 'error' ? 6000 : 4000;
    const expire = (id: number) => {
      clearTimeout(expiry.get(id));
      expiry.set(
        id,
        setTimeout(() => {
          expiry.delete(id);
          set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
        }, duration),
      );
    };
    // If the same toast is already showing, keep that one toast and restart its
    // timer, so that a repeated message (such as "Your session could not be
    // renewed just now" after several failed renewals) does not stack up.
    const same = get().toasts.find((t) => t.type === type && t.message === message);
    if (same) {
      expire(same.id);
      return same.id;
    }
    const id = nextId++;
    const fromEndedSession =
      type === 'error' &&
      (useAuthStore.getState().status !== 'authenticated' ||
        !!about.aboutSession ||
        isSessionRefusal(about.cause));
    const code = errorCode(about.cause);
    set((s) => ({
      toasts: [
        ...s.toasts,
        {
          id,
          type,
          message,
          ...(fromEndedSession ? { fromEndedSession } : {}),
          ...(code !== undefined ? { code } : {}),
        },
      ],
    }));
    expire(id);
    return id;
  },
  remove: (id) => {
    clearTimeout(expiry.get(id));
    expiry.delete(id);
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));
