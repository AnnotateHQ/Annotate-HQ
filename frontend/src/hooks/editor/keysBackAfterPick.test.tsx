import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { numberBoxKeys, sliderKeysBack, useKeysBackAfterPick } from './keysBackAfterPick';

function List() {
  const keysBack = useKeysBackAfterPick();
  return (
    <select aria-label="What Liver finds" data-own-keys defaultValue="liver" {...keysBack.props}>
      <option value="liver">Liver</option>
      <option value="esophagus">Esophagus</option>
    </select>
  );
}

function Box() {
  return <input aria-label="Width" type="number" defaultValue="300" onKeyDown={numberBoxKeys} />;
}

function Slider() {
  return (
    <input
      aria-label="Opacity"
      type="range"
      min="0"
      max="100"
      defaultValue="50"
      {...sliderKeysBack}
    />
  );
}

/** The keydown events the editor's window listener sees, aimed at the page. */
function keysAtThePage(): { keys: string[]; stop: () => void } {
  const keys: string[] = [];
  const listen = (e: KeyboardEvent) => {
    if (e.target === document.body) keys.push(e.key);
  };
  window.addEventListener('keydown', listen);
  return { keys, stop: () => window.removeEventListener('keydown', listen) };
}

// The same key press that removes the focus from the list or box must reach the
// editor, so the user does not have to press the key twice.
describe('a letter on a list, a box or a slider over the editor', () => {
  let stop = () => {};
  afterEach(() => stop());

  it('moves on to the editor at once from a closed list, which keeps its choice', () => {
    const seen = keysAtThePage();
    stop = seen.stop;
    render(<List />);
    const list = screen.getByLabelText<HTMLSelectElement>('What Liver finds');
    list.focus();
    fireEvent.keyDown(list, { key: 'e' });
    expect(list.value).toBe('liver');
    expect(document.activeElement).not.toBe(list);
    expect(seen.keys).toEqual(['e']);
  });

  it('moves on to the editor at once from a number box, which keeps its number', () => {
    const seen = keysAtThePage();
    stop = seen.stop;
    render(<Box />);
    const box = screen.getByLabelText<HTMLInputElement>('Width');
    box.focus();
    fireEvent.keyDown(box, { key: 'e' });
    expect(box.value).toBe('300');
    expect(document.activeElement).not.toBe(box);
    expect(seen.keys).toEqual(['e']);
  });

  // The slider gives the focus back a moment after the mouse button is
  // released; a key pressed in that moment must not be lost.
  it('moves on to the editor at once from a slider still focused, which keeps its value', () => {
    const seen = keysAtThePage();
    stop = seen.stop;
    render(<Slider />);
    const slider = screen.getByLabelText<HTMLInputElement>('Opacity');
    slider.focus();
    fireEvent.keyDown(slider, { key: 'e' });
    expect(slider.value).toBe('50');
    expect(document.activeElement).not.toBe(slider);
    expect(seen.keys).toEqual(['e']);
  });

  it('keeps the arrows on a slider reached with Tab', () => {
    const seen = keysAtThePage();
    stop = seen.stop;
    render(<Slider />);
    const slider = screen.getByLabelText('Opacity');
    slider.focus();
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(slider);
    expect(seen.keys).toEqual([]);
  });

  it('keeps digits in the number box', () => {
    const seen = keysAtThePage();
    stop = seen.stop;
    render(<Box />);
    const box = screen.getByLabelText('Width');
    box.focus();
    fireEvent.keyDown(box, { key: '5' });
    expect(document.activeElement).toBe(box);
    expect(seen.keys).toEqual([]);
  });
});
