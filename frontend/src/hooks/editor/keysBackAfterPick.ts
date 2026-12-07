import { useRef } from 'react';
import { typedWithAltGr } from './keyGuard';

/** On Enter or Escape, removes the focus from the control once it has taken
 *  what was typed or chosen. */
function givesBackOnEnterOrEscape(e: React.KeyboardEvent<HTMLElement>): void {
  if (e.key === 'Enter' || e.key === 'Escape') {
    const control = e.currentTarget;
    // Deferred so the control first takes the choice.
    setTimeout(() => control.blur(), 0);
  }
}

/** For a key the control does not use: removes the focus from the control and
 *  sends the key again from the page body. The editor ignores keys aimed at a
 *  list or a box, so without the resend the press would be lost and only the
 *  next press would reach the editor. */
function letGoAndPassOn(e: React.KeyboardEvent<HTMLElement>): void {
  e.preventDefault();
  e.currentTarget.blur();
  const { key, code, shiftKey } = e;
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', { key, code, shiftKey, bubbles: true, cancelable: true }),
  );
}

/**
 * Makes a list over the editor (a <select> with data-own-keys) give the
 * keyboard back to the editor once a choice is made in it. A list that keeps
 * the focus takes Q/E, the numbers and the arrows, so every editor shortcut
 * seems to stop working (for example after choosing a brush size).
 *
 * The list removes its focus after a pick with the mouse, and after Enter or
 * Escape. It does not do so after each arrow press, because on Windows every
 * arrow press on a closed list counts as a pick.
 *
 * A list opened and closed again without a change (Escape, Enter or a second
 * click on the open list) keeps the focus, because the page sees neither a key
 * nor a change while the list is open. On a focused, closed list, a letter, a
 * digit or a space would pick the first entry starting with it (E would pick
 * "Esophagus"). So such a key never changes the list: like in a number box
 * (numberBoxKeys), the list removes its focus and the key goes on to the
 * editor. Arrows still move through the list.
 *
 * Spread `props` on the <select> and call `picked(e.currentTarget)` in its
 * onChange.
 */
export function useKeysBackAfterPick() {
  const byPointer = useRef(false);
  return {
    props: {
      onPointerDown: () => {
        byPointer.current = true;
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        byPointer.current = false;
        const modified = (e.ctrlKey || e.metaKey || e.altKey) && !typedWithAltGr(e);
        if (e.key.length === 1 && !modified) {
          letGoAndPassOn(e);
          return;
        }
        givesBackOnEnterOrEscape(e);
      },
    },
    picked: (control: HTMLElement) => {
      if (!byPointer.current) return;
      byPointer.current = false;
      control.blur();
    },
  };
}

/**
 * The same for a checkbox over the editor ("Show labels text", "Finer
 * outlines"). A checkbox that keeps the focus after a click takes every key,
 * and Space unticks it again. Spread this on the checkbox's <label>, which
 * receives the click whether it lands on the box or on the text (a click on
 * the text focuses the box too). The box removes its focus after a mouse
 * click. A box ticked from the keyboard (Space, which fires a click with
 * detail 0) keeps the focus.
 */
export const checkboxKeysBack = {
  onClick: (e: React.MouseEvent<HTMLElement>) => {
    if (e.detail === 0) return;
    const box = e.currentTarget.querySelector('input');
    // Deferred until the box has handled the click and the focus that a click
    // on the label gives it.
    setTimeout(() => box?.blur(), 0);
  },
};

/**
 * The same for a button that stays on screen once clicked (the sidebar's
 * tabs). A button that keeps the focus after a mouse click is drawn with the
 * browser's focus outline at the next key press, so it looks picked, and
 * Enter or Space presses it again. It removes its focus when the mouse button
 * is released on it; a button reached with Tab keeps it. Spread this on the
 * <button>.
 */
export const buttonKeysBack = {
  onMouseUp: (e: React.MouseEvent<HTMLElement>) => e.currentTarget.blur(),
};

/**
 * The same for a slider over the editor (Opacity, Brightness and Contrast in
 * Appearance). A slider that keeps the focus takes every key, and the arrows
 * move the slider instead of the frame. The slider removes its focus when the
 * mouse button is released, wherever the pointer is then, and after Enter or
 * Escape. Arrows still move a slider reached with Tab. A letter, a digit or
 * a space, which a slider does not use, removes the focus and goes on to the
 * editor, as in a list: a key pressed just after the mouse button is
 * released, before the slider has removed its focus, is not lost.
 * Spread this on the <input type="range">.
 */
export const sliderKeysBack = {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
    const slider = e.currentTarget;
    window.addEventListener('pointerup', () => setTimeout(() => slider.blur(), 0), {
      once: true,
    });
  },
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
    const modified = (e.ctrlKey || e.metaKey || e.altKey) && !typedWithAltGr(e);
    if (e.key.length === 1 && !modified) {
      letGoAndPassOn(e);
      return;
    }
    givesBackOnEnterOrEscape(e);
  },
};

/**
 * Key handling for a number box over the editor (Centre and Width of a CT
 * window, From and To in Track). Enter and Escape remove the focus so the
 * editor gets its keys back, as after a pick in a list. A letter or a space is
 * not typed into the box (E would make "1250e", which is not a number):
 * instead the box removes its focus and the key goes on to the editor.
 */
export function numberBoxKeys(e: React.KeyboardEvent<HTMLInputElement>): void {
  if ((e.ctrlKey || e.metaKey || e.altKey) && !typedWithAltGr(e)) return;
  if (e.key === 'Enter' || e.key === 'Escape') {
    e.currentTarget.blur();
    return;
  }
  if (e.key.length === 1 && !/[0-9.-]/.test(e.key)) letGoAndPassOn(e);
}
