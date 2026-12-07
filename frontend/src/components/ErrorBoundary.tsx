import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** The boundary starts again, without the error, whenever this changes
   *  (for example the page's path, so that leaving a page that stopped
   *  shows the next page). */
  resetKey?: unknown;
  /** What is shown in place of the children after an error; `reset` renders
   *  them again. Without it, a notice with a way back to the home page. */
  fallback?: (reset: () => void, error: Error) => ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

/** The notice shown when the page stopped because of an error. */
export function StoppedNotice({ error, onHome }: { error: Error | null; onHome: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center min-h-screen bg-slate-50 dark:bg-gray-950 px-6">
      <div className="max-w-md text-center">
        <h1 className="text-lg font-semibold text-slate-900 dark:text-white mb-2">
          Something went wrong
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">
          The page stopped because of an error. Return to the home page and try again.
        </p>
        {/* The error message and stack are shown only in development builds:
            they help developers and mean nothing to the person using the app. */}
        {import.meta.env.DEV && error && (
          <pre className="text-left text-xs bg-slate-100 dark:bg-gray-800 border border-slate-200 dark:border-slate-700 rounded-lg p-3 mb-4 max-h-48 overflow-auto whitespace-pre-wrap text-slate-600 dark:text-slate-300">
            {error.stack ?? error.message}
          </pre>
        )}
        <button onClick={onHome} className="btn-primary text-sm">
          Return to Home
        </button>
      </div>
    </div>
  );
}

export default class ErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Uncaught error:', error, info.componentStack);
  }

  override componentDidUpdate(previous: Props) {
    if (this.state.hasError && !Object.is(previous.resetKey, this.props.resetKey)) this.reset();
  }

  reset = () => this.setState({ hasError: false, error: null });

  override render() {
    const { error } = this.state;
    if (this.state.hasError && error) {
      if (this.props.fallback) return this.props.fallback(this.reset, error);
      return (
        <StoppedNotice
          error={error}
          onHome={() => {
            this.reset();
            window.location.href = '/';
          }}
        />
      );
    }
    return this.props.children;
  }
}
