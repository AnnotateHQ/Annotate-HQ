import {
  measureAngle,
  measureEllipse,
  measureLength,
  type Measure,
  type XY,
} from '../../lib/scanMeasure';
import { realValue, showReal, showValue } from '../../lib/scanSeries';
import type { ScanVolume } from '../../lib/scanVolume';
import type { ScanMeta } from '../../types';

const MEASURE_COLOR = '#facc15';
const labelStyle = { paintOrder: 'stroke', stroke: '#000', strokeWidth: 3 } as const;

/**
 * One measurement drawn over a view: a length in mm, an angle in degrees, or
 * an ellipse with the values inside it. ``to`` places a point of the view (in
 * voxels) in the drawing's own pixels, so the mark is the same size at any
 * zoom and on any view.
 */
export default function MeasureMark({
  m,
  to,
  meta,
  volume,
}: {
  m: Measure;
  to: (p: XY) => XY;
  meta: ScanMeta;
  volume: ScanVolume | null;
}) {
  const dot = (p: XY) => {
    const [x, y] = to(p);
    return <circle cx={x} cy={y} r={2.5} fill={MEASURE_COLOR} />;
  };
  const text = (p: XY, lines: string[]) => {
    const [x, y] = to(p);
    return (
      <text x={x + 6} y={y - 6} fill={MEASURE_COLOR} fontSize={12} style={labelStyle}>
        {lines.map((line, i) => (
          <tspan key={i} x={x + 6} dy={i === 0 ? 0 : 14}>
            {line}
          </tspan>
        ))}
      </text>
    );
  };
  if (m.kind === 'length') {
    const [x1, y1] = to(m.a);
    const [x2, y2] = to(m.b);
    // Place the length past the end of the line, out of its way: beside the end
    // of a mostly horizontal line, and above or below the end of a mostly
    // vertical one. A fixed position (up and to the right) would overlap a
    // vertical line.
    const across = Math.abs(x2 - x1) >= Math.abs(y2 - y1);
    const right = x2 >= x1;
    const down = y2 > y1;
    return (
      <g>
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={MEASURE_COLOR} strokeWidth={1.5} />
        {dot(m.a)}
        {dot(m.b)}
        <text
          x={across ? x2 + (right ? 8 : -8) : x2}
          y={across ? y2 + 4 : down ? y2 + 16 : y2 - 8}
          textAnchor={across ? (right ? 'start' : 'end') : 'middle'}
          fill={MEASURE_COLOR}
          fontSize={12}
          style={labelStyle}
        >
          {`${measureLength(m, meta.spacing).toFixed(1)} mm`}
        </text>
      </g>
    );
  }
  if (m.kind === 'angle') {
    const [ax, ay] = to(m.a);
    const [vx, vy] = to(m.vertex);
    const [bx, by] = to(m.b);
    const arms = `${ax},${ay} ${vx},${vy} ${bx},${by}`;
    return (
      <g>
        <polyline points={arms} fill="none" stroke={MEASURE_COLOR} strokeWidth={1.5} />
        {dot(m.a)}
        {dot(m.vertex)}
        {dot(m.b)}
        {text(m.vertex, [`${measureAngle(m, meta.spacing).toFixed(1)}°`])}
      </g>
    );
  }
  const [x1, y1] = to(m.a);
  const [x2, y2] = to(m.b);
  const stats = volume ? measureEllipse(volume, m, meta.spacing) : null;
  const unit = meta.hounsfield ? ' HU' : '';
  return (
    <g>
      <ellipse
        cx={(x1 + x2) / 2}
        cy={(y1 + y2) / 2}
        rx={Math.abs(x2 - x1) / 2}
        ry={Math.abs(y2 - y1) / 2}
        fill="none"
        stroke={MEASURE_COLOR}
        strokeWidth={1.5}
      />
      {stats &&
        text(
          [Math.max(m.a[0], m.b[0]), Math.min(m.a[1], m.b[1])],
          [
            // In the scan's real values, not the stored numbers of a scan stored scaled.
            `Mean ${showReal(meta, realValue(meta, stats.mean))}${unit} ± ${showReal(meta, stats.sd * Math.abs(meta.scale?.slope ?? 1))}`,
            `Min ${showValue(meta, stats.min)} · Max ${showValue(meta, stats.max)}`,
            `Area ${stats.areaMm2 >= 100 ? (stats.areaMm2 / 100).toFixed(2) + ' cm²' : stats.areaMm2.toFixed(1) + ' mm²'}`,
          ],
        )}
    </g>
  );
}
