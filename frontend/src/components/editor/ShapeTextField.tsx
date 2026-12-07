import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, type EditorAnnotation } from '../../stores/editor';
import { SHAPE_TEXT_MAX, textOfObject } from '@/lib/shapeText';

/**
 * A short text on a shape, such as "left hand". Text written on one shape
 * applies to every shape of the same object on every frame. It is saved on
 * Enter or when the field loses focus, and Escape restores the saved text.
 * The text is shown on the video next to the shape.
 */
export default function ShapeTextField({
  id,
  shape,
  readOnly,
}: {
  id: string;
  shape: EditorAnnotation;
  readOnly: boolean;
}) {
  const annotations = useAnnotationStore((s) => s.annotations);
  const userId = useAuthStore((s) => s.user?.id);
  const stored = textOfObject(annotations, shape, userId);
  const [text, setText] = useState(stored);
  const input = useRef<HTMLInputElement>(null);
  // Picks up changes made elsewhere (undo, or an edit on another shape of the
  // same object).
  const [storedSeen, setStoredSeen] = useState(stored);
  if (storedSeen !== stored) {
    setStoredSeen(stored);
    setText(stored);
  }

  // "Add text" on the canvas menu focuses this field and selects its text.
  const focusFor = useEditorUIStore((s) => s.shapeTextFor);
  useEffect(() => {
    if (focusFor !== shape.id) return;
    input.current?.focus();
    input.current?.select();
    useEditorUIStore.getState().setShapeTextFor(null);
  }, [focusFor, shape.id]);

  const commit = () => {
    if (readOnly || text.trim() === stored) return;
    useAnnotationStore.getState().setObjectText(shape.id, text);
  };

  return (
    <input
      ref={input}
      id={id}
      type="text"
      value={text}
      maxLength={SHAPE_TEXT_MAX}
      placeholder={readOnly ? '' : 'e.g. left hand'}
      readOnly={readOnly}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setText(stored);
          // Blur on the next frame, once the text is back to the saved value,
          // so that the save on blur finds nothing to save.
          requestAnimationFrame(() => input.current?.blur());
        }
      }}
      className={`flex-1 min-w-0 px-2 py-0.5 rounded border border-gray-300 text-xs text-gray-800 dark:border-slate-600 dark:text-gray-100 ${
        readOnly ? 'bg-gray-100 cursor-not-allowed dark:bg-gray-900' : 'bg-white dark:bg-gray-950'
      }`}
    />
  );
}
