import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import AnnotationsByType from './AnnotationsByType';

const { axes } = vi.hoisted(() => ({ axes: [] as Record<string, unknown>[] }));
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  // Without a size (jsdom has no layout), the chart renders nothing, so the container and the
  // chart are replaced by plain wrappers, and XAxis records the props it receives.
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    ResponsiveContainer: Pass,
    BarChart: Pass,
    XAxis: (props: Record<string, unknown>) => {
      axes.push(props);
      return null;
    },
  };
});

describe('AnnotationsByType', () => {
  // With two shapes, the axis must not show ticks such as 0.5 and 1.5.
  it('counts on whole numbers only', () => {
    render(
      <AnnotationsByType
        annotationBarData={[{ name: 'Box', count: 2 }]}
        totalAnnotationCounts={{ rectangle: 2 }}
        totalAnnotations={2}
      />,
    );
    expect(axes.length).toBeGreaterThan(0);
    expect(axes.every((a) => a.allowDecimals === false)).toBe(true);
  });
});
