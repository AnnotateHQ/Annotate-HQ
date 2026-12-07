import type { ToolId } from '@/stores/editor/types';

/** Tools that draw a shape with a label; they belong to the Shapes mode. */
export const SHAPE_DRAWING_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>([
  'polygon',
  'rectangle',
  'point',
  'ai_tools',
  'paint',
  'erase',
]);

/** Tools that draw with a label. Switching away from one remembers it with its
 *  label, so W can switch back to it. */
export const LABELLED_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>([...SHAPE_DRAWING_TOOLS, 'tag']);

/** Tools that make or change shapes: none may be picked while shapes are locked. */
export const SHAPE_CHANGING_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>([
  ...SHAPE_DRAWING_TOOLS,
  'group',
  'slice',
]);

/** Tools for which the editor does not show "Select a label first to draw":
 *  they need no label chosen, working on shapes already drawn (group, slice)
 *  or on none (select, issue). AI tools ask for their label themselves. */
export const NO_LABEL_NOTICE_TOOLS: ReadonlySet<ToolId> = new Set<ToolId>([
  'select',
  'issue',
  'group',
  'slice',
  'ai_tools',
]);
