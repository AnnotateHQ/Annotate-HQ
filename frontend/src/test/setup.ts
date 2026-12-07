import '@testing-library/jest-dom/vitest';

// jsdom lacks ResizeObserver, which recharts' ResponsiveContainer needs. A no-op
// stub lets chart components render (charts won't size, but surrounding DOM does).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = globalThis.ResizeObserver || ResizeObserverStub;
