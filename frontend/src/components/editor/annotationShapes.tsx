import type { RefObject } from 'react';
import type { Point } from '@/lib/geometry';
import { Group, Line, Rect, Circle, Text } from 'react-konva';
import type { EditorAnnotation } from '../../stores/editor';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { normalizeHex, withAlpha } from '../../lib/labelColor';
import { shownVertices } from '../../lib/simplifyOutline';

export interface ShapeRenderCtx {
  dragGeoRef: RefObject<{ id: string; geometry: Point[] } | null>;
  selectedAnnotationId: string | null;
  hoveredAnnotationId: string | null;
  /** Group of the hovered or selected annotation, so the whole object highlights as one. */
  hoveredGroupId: number | null;
  selectedGroupId: number | null;
  hoveredVertex: { annotationId: string; index: number } | null;
  /** The vertex being dragged, whose dot is always drawn. */
  draggedVertex: { annotationId: string; index: number } | null;
  /** The least distance between two dots drawn on an outline (shownVertices). */
  dotGap: number;
  /** Outlines shown in place of some shapes' own while the shape bar's points
   *  slider is moved (annotationStore.outlinePreview). */
  outlinePreview: ReadonlyMap<string, Point[]> | null;
  getAnnColor: (ann: EditorAnnotation) => string;
  opacityHex: string;
  invScale: number;
  currentUserId: string | undefined;
  showLabelNames: boolean;
  activeTool: string;
  setSelectedAnnotationId: (id: string | null) => void;
  setHoveredAnnotationId: (id: string | null) => void;
}

/** Black or white caption, whichever contrasts better with `hex` (W3C relative
 *  luminance), so a label name is legible on both bright and dark label colours. */
function contrastingTextColor(hex: string): string {
  // Expand a short colour such as "#0f0" to six digits first, so it can be measured.
  const h = normalizeHex(hex).replace('#', '');
  if (h.length < 6) return '#ffffff';
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const r = toLinear(parseInt(h.slice(0, 2), 16) / 255);
  const g = toLinear(parseInt(h.slice(2, 4), 16) / 255);
  const b = toLinear(parseInt(h.slice(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? '#000000' : '#ffffff';
}

/**
 * A readable label chip anchored with its bottom-left at (x, y): the label colour
 * as a near-opaque background (so a bright video frame can't wash it out) with a
 * bold, contrasting caption sized large enough to read.
 */
function labelChip(x: number, y: number, text: string, color: string, invScale: number) {
  const fontSize = 14 * invScale;
  const padX = 5 * invScale;
  const padY = 3 * invScale;
  const h = fontSize + padY * 2;
  const w = text.length * fontSize * 0.6 + padX * 2;
  return (
    <Group listening={false}>
      <Rect
        x={x}
        y={y - h}
        width={w}
        height={h}
        fill={color}
        cornerRadius={3 * invScale}
        opacity={0.95}
      />
      <Text
        x={x + padX}
        y={y - h + padY}
        text={text}
        fontSize={fontSize}
        fontStyle="bold"
        fill={contrastingTextColor(color)}
      />
    </Group>
  );
}

/**
 * Render one annotation's Konva shapes (polygon / polyline / bounding box /
 * point) with selection + hover handles and an optional label chip. Pure given
 * its render context; the live drag geometry is read from `dragGeoRef`.
 */
export function renderAnnotation(ann: EditorAnnotation, ctx: ShapeRenderCtx) {
  const {
    dragGeoRef,
    selectedAnnotationId,
    hoveredAnnotationId,
    hoveredGroupId,
    selectedGroupId,
    hoveredVertex,
    draggedVertex,
    dotGap,
    outlinePreview,
    getAnnColor,
    opacityHex,
    invScale,
    currentUserId,
    showLabelNames,
    activeTool,
    setSelectedAnnotationId,
    setHoveredAnnotationId,
  } = ctx;
  const isSelectTool = activeTool === 'select';
  // Use the local drag geometry ref for the annotation being dragged, because
  // it is always current.
  const dg = dragGeoRef.current;
  const preview = outlinePreview?.get(ann.id);
  const geo = dg && dg.id === ann.id ? dg.geometry : (preview ?? ann.geometry);

  // Stroke highlight is group-aware: hovering/selecting any component lights up the
  // whole object (e.g. a disconnected skin), so it's clear the parts belong together.
  const isSelectedSelf = ann.id === selectedAnnotationId;
  const isHoveredSelf = ann.id === hoveredAnnotationId;
  const inSelectedGroup = selectedGroupId != null && ann.groupId === selectedGroupId;
  const inHoveredGroup = hoveredGroupId != null && ann.groupId === hoveredGroupId;
  const isSelected = isSelectedSelf || inSelectedGroup;
  const isHovered = isHoveredSelf || inHoveredGroup;
  // Editable vertices/handles show only on the specific shape under the cursor.
  const showHandles = isSelectedSelf || isHoveredSelf;
  const color = getAnnColor(ann);
  const fillColor = withAlpha(color, opacityHex);
  const strokeColor = isSelected ? '#ffffff' : isHovered ? '#ffffff' : color;
  const strokeW = (isSelected ? 3 : isHovered ? 2.5 : 2) * invScale;
  const vertexRadius = 4 * invScale;
  const handleRectSize = 6 * invScale;

  // Dashed stroke for annotations created by other users
  const isOtherUser = isOthersAnnotation(ann, currentUserId);
  const dashPattern = isOtherUser ? [6 * invScale, 4 * invScale] : undefined;

  // The chip shows the label's name when names are shown, and always shows
  // the text written on the shape (such as "left hand").
  const chipText = [showLabelNames ? ann.labelName : '', ann.text ?? '']
    .filter(Boolean)
    .join(' · ');
  const labelText = chipText
    ? labelChip(geo[0]?.[0] ?? 0, geo[0]?.[1] ?? 0, chipText, color, invScale)
    : null;

  switch (ann.type) {
    case 'polygon':
    case 'mask':
    case 'polyline': {
      // A mask is stored as its outline, so it is drawn like a polygon.
      const closed = ann.type !== 'polyline';
      const flatPoints = geo.flat();
      const dragged = draggedVertex?.annotationId === ann.id ? draggedVertex.index : undefined;
      return (
        <Group key={ann.id} listening={isSelectTool}>
          {/* While the points slider is moved: the outline as it is, thin and
              dashed under the reduced one, so what would change can be seen. */}
          {preview && (
            <Line
              points={ann.geometry.flat()}
              closed={closed}
              stroke="#ffffff"
              opacity={0.7}
              strokeWidth={1 * invScale}
              dash={[4 * invScale, 3 * invScale]}
              listening={false}
            />
          )}
          <Line
            points={flatPoints}
            closed={closed}
            fill={closed ? fillColor : undefined}
            stroke={strokeColor}
            strokeWidth={strokeW}
            dash={dashPattern}
            hitStrokeWidth={10 * invScale}
            onClick={() => activeTool === 'select' && setSelectedAnnotationId(ann.id)}
            onMouseEnter={() => activeTool === 'select' && setHoveredAnnotationId(ann.id)}
            onMouseLeave={() => setHoveredAnnotationId(null)}
          />
          {/* Vertices (shown on the specific shape under the cursor), fewer
              where they are crowded (shownVertices) */}
          {showHandles &&
            shownVertices(geo, dotGap, dragged).map((i) => {
              const pt = geo[i]!;
              // A hovered vertex is counted on the shape's own points, which a
              // preview does not show.
              const isVtxHovered =
                !preview && hoveredVertex?.annotationId === ann.id && hoveredVertex?.index === i;
              return (
                <Circle
                  key={i}
                  x={pt[0]}
                  y={pt[1]}
                  radius={isVtxHovered ? vertexRadius * 1.5 : vertexRadius}
                  fill="#ffffff"
                  stroke={color}
                  strokeWidth={isVtxHovered ? 2 * invScale : 1 * invScale}
                />
              );
            })}
          {labelText}
        </Group>
      );
    }

    case 'bounding_box': {
      if (geo.length < 4) return null;
      // length >= 4 checked above: corners 0 and 2 exist.
      const [g0, , g2] = geo as [Point, Point, Point, ...Point[]];
      const bx = Math.min(g0[0], g2[0]);
      const by = Math.min(g0[1], g2[1]);
      const bw = Math.abs(g2[0] - g0[0]);
      const bh = Math.abs(g2[1] - g0[1]);

      // 8 resize handles: 4 corners + 4 edge midpoints
      const handles: Point[] = [
        [bx, by],
        [bx + bw, by],
        [bx + bw, by + bh],
        [bx, by + bh],
        [bx + bw / 2, by],
        [bx + bw, by + bh / 2],
        [bx + bw / 2, by + bh],
        [bx, by + bh / 2],
      ];

      return (
        <Group key={ann.id} listening={isSelectTool}>
          <Rect
            x={bx}
            y={by}
            width={bw}
            height={bh}
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth={strokeW}
            dash={dashPattern}
            onClick={() => activeTool === 'select' && setSelectedAnnotationId(ann.id)}
            onMouseEnter={() => activeTool === 'select' && setHoveredAnnotationId(ann.id)}
            onMouseLeave={() => setHoveredAnnotationId(null)}
            hitStrokeWidth={10 * invScale}
          />
          {/* Resize handles (shown on the specific shape under the cursor) */}
          {showHandles &&
            handles.map((h, i) => {
              const isHdlHovered =
                hoveredVertex?.annotationId === ann.id && hoveredVertex?.index === i;
              return (
                <Rect
                  key={i}
                  x={h[0] - handleRectSize / 2}
                  y={h[1] - handleRectSize / 2}
                  width={handleRectSize}
                  height={handleRectSize}
                  fill="#ffffff"
                  stroke={color}
                  strokeWidth={isHdlHovered ? 2 * invScale : 1 * invScale}
                />
              );
            })}
          {chipText && labelChip(bx, by, chipText, color, invScale)}
        </Group>
      );
    }

    case 'point': {
      const anchor = geo[0];
      if (!anchor) return null;
      return (
        <Group key={ann.id} listening={isSelectTool}>
          <Circle
            x={anchor[0]}
            y={anchor[1]}
            radius={(isSelectedSelf ? 8 : 6) * invScale}
            fill={color}
            stroke={isSelected ? '#ffffff' : isHovered ? '#ffffff' : color}
            strokeWidth={isSelected || isHovered ? 2 * invScale : 0}
            dash={dashPattern}
            onClick={() => activeTool === 'select' && setSelectedAnnotationId(ann.id)}
            onMouseEnter={() => activeTool === 'select' && setHoveredAnnotationId(ann.id)}
            onMouseLeave={() => setHoveredAnnotationId(null)}
          />
          {labelText}
        </Group>
      );
    }

    default:
      return null;
  }
}
