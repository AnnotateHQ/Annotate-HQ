import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TextBar from './TextBar';
import { fetchFreeTextLabel, type Label } from '../../api/labels';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import type { EditorAnnotation } from '../../stores/editor/types';
import { useToastStore } from '../../stores/toastStore';

vi.mock('../../api/labels', () => ({ fetchFreeTextLabel: vi.fn() }));

const label = (id: string, name: string, label_type = 'text') =>
  ({ id, name, color: '#f00', label_type }) as Label;
const FREE = label('f', 'Free text');
const LABELS = [FREE, label('b', 'Blood'), label('q', 'Quality'), label('s', 'Tool', 'shape')];

const written = (over: Partial<EditorAnnotation> = {}): EditorAnnotation => ({
  id: 't1',
  labelId: 'f',
  labelName: 'Free text',
  labelColor: '#f00',
  frameNumber: 10,
  type: 'text',
  text: 'Dissecting the plane',
  geometry: [],
  createdById: 'me',
  source: 'manual',
  visible: true,
  ...over,
});

const box = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const texts = () => useAnnotationStore.getState().annotations;
const write = (words: string) => fireEvent.change(box(), { target: { value: words } });
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' });
const esc = () => fireEvent.keyDown(box(), { key: 'Escape' });
const press = (key: string) => fireEvent.keyDown(document.body, { key });
const chosen = () => useEditorUIStore.getState().activeLabelId;

function show(labels = LABELS, save = () => {}, freeKnown = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (freeKnown) client.setQueryData(['free-text-label', 'w1'], FREE);
  return render(
    <QueryClientProvider client={client}>
      <TextBar labels={labels} workspaceId="w1" save={save} />
    </QueryClientProvider>,
  );
}

describe('TextBar', () => {
  beforeEach(() => {
    vi.mocked(fetchFreeTextLabel).mockReset();
    vi.mocked(fetchFreeTextLabel).mockResolvedValue(FREE);
    useAuthStore.setState({ user: { id: 'me' } as never, status: 'authenticated' });
    useEditorUIStore.setState({
      activeLabelId: null,
      eventRangeStart: null,
      hiddenAnnotatorIds: new Set(),
      autoAdvanceOnTag: false,
    });
    usePlaybackStore.setState({
      currentFrame: 10,
      clips: null,
      keyframes: null,
      keptOnly: false,
      totalFrames: 100,
    } as never);
    useAnnotationStore.setState({
      annotations: [],
      readOnly: false,
      readOnlyTransient: false,
      finalLayer: false,
      undoStack: [],
      redoStack: [],
      isDirty: false,
    });
  });

  describe('Free text', () => {
    it('is there with nothing set up, ready to type in', async () => {
      show([label('s', 'Tool', 'shape')], () => {}, false);
      await screen.findByRole('textbox');
      expect(document.activeElement).toBe(box());
      expect(box().placeholder).toMatch(/^Write anything about this frame/);
      write('Whatever comes to mind');
      expect(texts()[0]).toMatchObject({ labelId: 'f', text: 'Whatever comes to mind' });
    });

    it('is first, and chosen, whatever other labels there are', () => {
      show();
      const names = screen.getAllByRole('button').map((b) => b.textContent);
      expect(names[0]).toMatch(/Free text/);
      expect(screen.getByRole('button', { name: /Free text/ }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    it('waits for Free text on a first visit, so words never go under another label', async () => {
      let answer: (l: Label) => void = () => {};
      vi.mocked(fetchFreeTextLabel).mockReturnValue(new Promise((r) => (answer = r)));
      const note = label('n', 'Note');
      show([note, label('s', 'Tool', 'shape')], () => {}, false);
      expect(screen.getByText('Loading…')).toBeTruthy();
      expect(screen.queryByRole('textbox')).toBeNull();
      press('1');
      expect(texts()).toHaveLength(0);
      await act(async () => answer(FREE));
      await screen.findByRole('textbox');
      expect(screen.getAllByRole('button')[0]!.textContent).toMatch(/Free text/);
      write('First words');
      expect(texts()[0]).toMatchObject({ labelId: 'f', text: 'First words' });
    });

    // A field the user is already typing in (such as the frame number) keeps
    // the focus when Free text arrives a moment after Text mode opens.
    it('leaves the focus in a field being typed in when Free text arrives', async () => {
      let answer: (l: Label) => void = () => {};
      vi.mocked(fetchFreeTextLabel).mockReturnValue(new Promise((r) => (answer = r)));
      const frameField = document.createElement('input');
      document.body.appendChild(frameField);
      show([label('s', 'Tool', 'shape')], () => {}, false);
      frameField.focus();
      await act(async () => answer(FREE));
      await screen.findByRole('textbox');
      expect(document.activeElement).toBe(frameField);
      frameField.remove();
    });

    it('explains why when Free text cannot be loaded', async () => {
      vi.mocked(fetchFreeTextLabel).mockRejectedValue(new Error('No connection'));
      show([label('s', 'Tool', 'shape')], () => {}, false);
      expect(await screen.findByText(/Text cannot be written here/)).toBeTruthy();
    });

    it('stores the text as it is typed, as an unsaved change', () => {
      show();
      write('Moderate');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ type: 'text', text: 'Moderate', frameNumber: 10 });
      expect(useAnnotationStore.getState().isDirty).toBe(true);
      write('Moderate bleeding');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]!.text).toBe('Moderate bleeding');
    });

    it('trims trailing spaces and leaves the box on Enter', () => {
      show();
      write('Moderate bleeding  ');
      enter();
      expect(texts()[0]!.text).toBe('Moderate bleeding');
      expect(document.activeElement).not.toBe(box());
    });

    it('adds nothing for Enter in an empty box', () => {
      show();
      enter();
      expect(texts()).toHaveLength(0);
    });

    it('starts a new line with Shift+Enter and stays in the box', () => {
      show();
      write('First');
      fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
      expect(document.activeElement).toBe(box());
    });

    // With Japanese, Chinese or Korean input, Enter confirms the word being
    // composed and Escape cancels it.
    it('leaves Enter and Escape to an input method composing a word', () => {
      show();
      write('Bleeding');
      fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
      fireEvent.keyDown(box(), { key: 'Escape', isComposing: true });
      expect(document.activeElement).toBe(box());
      expect(texts()[0]!.text).toBe('Bleeding');
    });

    it("shows the frame's text, edits it in place, and removes it when emptied", () => {
      useAnnotationStore.setState({ annotations: [written()] });
      show();
      expect(box().value).toBe('Dissecting the plane');
      write('Dissecting the hilum');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ id: 't1', text: 'Dissecting the hilum' });
      write('');
      expect(texts()).toHaveLength(0);
    });

    it('stores no text made only of spaces or invisible characters', () => {
      show();
      write('   ');
      write('​​');
      expect(texts()).toHaveLength(0);
    });

    it('undoes everything typed with Escape', () => {
      show();
      write('Not');
      write('Not this');
      esc();
      expect(texts()).toHaveLength(0);
      expect(box().value).toBe('');
    });

    it('puts a changed text back with Esc', () => {
      useAnnotationStore.setState({ annotations: [written()] });
      show();
      write('Something else');
      write('Something else again');
      esc();
      expect(texts()[0]!.text).toBe('Dissecting the plane');
    });

    it('undoes a whole round of typing in one step', () => {
      show();
      write('a');
      write('ab');
      write('abc');
      act(() => {
        useAnnotationStore.getState().undo();
      });
      expect(texts()).toHaveLength(0);
    });

    it('leaves the text on its frame when the current frame changes', () => {
      show();
      write('On ten');
      act(() => usePlaybackStore.setState({ currentFrame: 11 }));
      expect(texts()[0]).toMatchObject({ frameNumber: 10, text: 'On ten' });
      expect(box().value).toBe('');
      write('On eleven');
      expect(texts().map((a) => [a.frameNumber, a.text])).toEqual([
        [10, 'On ten'],
        [11, 'On eleven'],
      ]);
    });
  });

  describe('a label', () => {
    it('is added to the frame by its number alone, without text', () => {
      show();
      box().blur();
      press('2');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ type: 'text', labelId: 'b', frameNumber: 10 });
      expect(texts()[0]!.text).toBeUndefined();
      expect(useAnnotationStore.getState().isDirty).toBe(true);
    });

    it('stays on the frame with the box ready for its text, and Tab goes on', () => {
      // Moving on after tagging is an Events mode setting; Text mode never moves.
      useEditorUIStore.setState({ autoAdvanceOnTag: true });
      show();
      box().blur();
      press('2');
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameNumber: 10 });
      expect(usePlaybackStore.getState().currentFrame).toBe(10);
      expect(document.activeElement).toBe(box());
      expect(box().placeholder).toBe('Blood: details (optional)');
      write('Near the hook');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ text: 'Near the hook', frameNumber: 10 });
      fireEvent.keyDown(box(), { key: 'Tab' });
      expect(usePlaybackStore.getState().currentFrame).toBe(11);
      expect(chosen()).toBeNull();
    });

    it('keeps a label with no text when Tab goes to the next frame', () => {
      show();
      box().blur();
      press('2');
      fireEvent.keyDown(box(), { key: 'Tab' });
      expect(texts()).toHaveLength(1);
      expect(texts()[0]!.text).toBeUndefined();
      expect(usePlaybackStore.getState().currentFrame).toBe(11);
    });

    it('ends a stretch marked with [, and the box asks for details, which are optional', () => {
      useEditorUIStore.setState({ eventRangeStart: 4, autoAdvanceOnTag: true });
      show();
      box().blur();
      press('2');
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
      expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
      // It does not move on: the details are for this stretch.
      expect(usePlaybackStore.getState().currentFrame).toBe(10);
      expect(document.activeElement).toBe(box());
      expect(box().placeholder).toBe('Blood: details (optional)');
      write('Near the hook');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ text: 'Near the hook', frameStart: 4, frameEnd: 10 });
    });

    it('keeps a stretch without details when the box is left with Enter', () => {
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      box().blur();
      press('2');
      enter();
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
      expect(texts()[0]!.text).toBeUndefined();
      expect(chosen()).toBeNull();
    });

    it('ends a stretch on its first frame with the label on that frame alone', () => {
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      box().blur();
      press('2');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]!.frameEnd).toBeUndefined();
      expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    });

    it('stays when its details are taken away', () => {
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      box().blur();
      press('2');
      write('Near the hook');
      write('');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]!.text).toBeUndefined();
    });

    it('is added by its number from an empty box, without typing the number', () => {
      show();
      expect(document.activeElement).toBe(box());
      const notTyped = !fireEvent.keyDown(box(), { key: '2' });
      expect(notTyped).toBe(true);
      expect(texts()[0]).toMatchObject({ labelId: 'b' });
    });

    it('is not added by a number typed after existing text', () => {
      show();
      write('Clip');
      const typed = fireEvent.keyDown(box(), { key: '2' });
      expect(typed).toBe(true);
      expect(texts().map((a) => a.labelId)).toEqual(['f']);
    });

    it('can be noted after another on the same frame', () => {
      show();
      fireEvent.keyDown(box(), { key: '2' });
      fireEvent.keyDown(box(), { key: '3' });
      expect(texts().map((a) => a.labelId)).toEqual(['b', 'q']);
    });

    it('is removed when its number is pressed again', () => {
      show();
      box().blur();
      press('2');
      press('2');
      expect(texts()).toHaveLength(0);
      expect(chosen()).toBeNull();
    });

    it('keeps its details when its number is pressed again, and selects them', () => {
      useAnnotationStore.setState({
        annotations: [written({ labelId: 'b', labelName: 'Blood', text: 'Near the hook' })],
      });
      show();
      box().blur();
      press('2');
      expect(texts()).toHaveLength(1);
      expect(box().value).toBe('Near the hook');
    });

    it('is noted by a click, as by its number, and listed over the box at once', () => {
      show();
      const button = screen.getByRole('button', { name: /^2\s*Blood/ });
      fireEvent.click(button);
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ labelId: 'b' });
      expect(texts()[0]!.text).toBeUndefined();
      expect(document.activeElement).toBe(box());
      expect(box().placeholder).toBe('Blood: details (optional)');
      write('Near the hook');
      expect(screen.getByRole('listitem')).toHaveTextContent('Blood Near the hook');
      // Leaving the box keeps it, listed, and back on Free text.
      enter();
      expect(texts()).toHaveLength(1);
      expect(screen.getByRole('listitem')).not.toHaveAttribute('aria-current');
      expect(chosen()).toBeNull();
      // Clicking it in the list opens it again.
      fireEvent.click(screen.getByTitle('Change this text'));
      expect(box().value).toBe('Near the hook');
    });

    it('is noted from a click in the Labels tab, as by its number', () => {
      show();
      act(() => useEditorUIStore.getState().askTextNote('q'));
      expect(texts().map((a) => a.labelId)).toEqual(['q']);
      act(() => useEditorUIStore.getState().askTextNote('q'));
      expect(texts()).toHaveLength(0);
    });

    it('is removed by a second click when it has no details, as by its number', () => {
      show();
      const button = screen.getByRole('button', { name: /^2\s*Blood/ });
      fireEvent.click(button);
      expect(texts()).toHaveLength(1);
      fireEvent.click(button);
      expect(texts()).toHaveLength(0);
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
    });

    it('lists no Free text over the box, which shows it', () => {
      show();
      write('Dissecting');
      expect(texts()).toHaveLength(1);
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
    });

    it('goes back to Free text with Enter', () => {
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      fireEvent.keyDown(box(), { key: '2' });
      expect(chosen()).toBe('b');
      enter();
      expect(chosen()).toBeNull();
      expect(screen.getByRole('button', { name: /Free text/ }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    it('is undone with Escape after a stretch, which returns to Free text', () => {
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      box().blur();
      press('2');
      write('Heavy');
      esc();
      expect(texts()).toHaveLength(0);
      expect(chosen()).toBeNull();
      expect(document.activeElement).not.toBe(box());
      press('3');
      expect(texts().map((a) => a.labelId)).toEqual(['q']);
    });

    it('is deselected on the next frame', () => {
      show();
      fireEvent.keyDown(box(), { key: '2' });
      fireEvent.keyDown(box(), { key: 'Tab' });
      expect(chosen()).toBeNull();
      expect(box().value).toBe('');
      expect(texts().map((a) => a.frameNumber)).toEqual([10]);
    });

    it('switches to Free text with 1 from an empty box', () => {
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      fireEvent.keyDown(box(), { key: '2' });
      const notTyped = !fireEvent.keyDown(box(), { key: '1' });
      expect(notTyped).toBe(true);
      expect(chosen()).toBe('f');
    });

    it('is noted over a marked stretch', () => {
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      box().blur();
      press('2');
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
    });

    it('is refused on a read-only sample', () => {
      useAnnotationStore.setState({ readOnly: true });
      show();
      press('2');
      expect(texts()).toHaveLength(0);
    });
  });

  it('types 1 as text in Free text, which is already label 1', () => {
    show();
    const typed = fireEvent.keyDown(box(), { key: '1' });
    expect(typed).toBe(true);
  });

  it('offers the text labels and no others', () => {
    show();
    expect(screen.getByRole('button', { name: /Blood/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Tool/ })).toBeNull();
  });

  it('never moves a text to the next label chosen', () => {
    show();
    write('First');
    enter();
    act(() => useEditorUIStore.getState().setActiveLabel('b', 'Blood', '#f00'));
    expect(box().value).toBe('');
    write('Second');
    expect(texts().map((a) => [a.labelId, a.text])).toEqual([
      ['f', 'First'],
      ['b', 'Second'],
    ]);
  });

  it('writes on the frame on screen after [, the stretch waiting for ]', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    expect(screen.getByText('From frame 4 to 10: ] ends the stretch here')).toBeTruthy();
    write('Here');
    expect(texts()[0]).toMatchObject({ frameNumber: 10 });
    expect(texts()[0]!.frameEnd).toBeUndefined();
    expect(useEditorUIStore.getState().eventRangeStart).toBe(4);
  });

  it('says where a stretch starts on its first frame', () => {
    useEditorUIStore.setState({ eventRangeStart: 10 });
    show();
    expect(
      screen.getByText('Stretch from frame 10: go to its last frame and press ]'),
    ).toBeTruthy();
  });

  it('asks for the label after ], then the box takes the text of the stretch', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    box().blur();
    press(']');
    expect(document.activeElement).toBe(box());
    expect(screen.getByTestId('text-asks-label').textContent).toMatch(
      /^Frames 4 to 10: press a label's number, 1 to \d$/,
    );
    expect(box().placeholder).toBe("Press a label's number");
    // The labels are outlined as the choices while the bar waits for one.
    const labels = screen.getAllByRole('button', { pressed: false });
    expect(labels.length).toBeGreaterThan(0);
    for (const b of labels) expect(b).toHaveClass('ring-2');
    expect(texts()).toHaveLength(0);
    fireEvent.keyDown(box(), { key: '2' });
    expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    expect(box().placeholder).toBe('Blood: details (optional)');
    write('Heavy');
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ text: 'Heavy', frameStart: 4, frameEnd: 10 });
  });

  it('takes a click on a label as the answer, as its number', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    fireEvent.click(screen.getByRole('button', { name: /^3\s*Quality/ }));
    expect(texts()[0]).toMatchObject({ labelId: 'q', frameStart: 4, frameEnd: 10 });
  });

  it('takes Free text, 1, for a stretch, made with the first key typed', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    const notTyped = !fireEvent.keyDown(box(), { key: '1' });
    expect(notTyped).toBe(true);
    expect(texts()).toHaveLength(0);
    expect(box().placeholder).toBe('Text for frames 4 to 10');
    write('Bleeding throughout');
    expect(texts()[0]).toMatchObject({
      labelId: 'f',
      text: 'Bleeding throughout',
      frameStart: 4,
      frameEnd: 10,
    });
    write('Bleeding throughout it');
    expect(texts()).toHaveLength(1);
  });

  it('keeps no Free text for a stretch when nothing is typed', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    fireEvent.keyDown(box(), { key: '1' });
    enter();
    expect(texts()).toHaveLength(0);
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });

  it('takes a number as the answer even when the frame has a text in the box', () => {
    useAnnotationStore.setState({ annotations: [written()] });
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    expect(box().value).toBe('Dissecting the plane');
    expect(fireEvent.keyDown(box(), { key: '2' })).toBe(false);
    expect(texts().find((a) => a.labelId === 'b')).toMatchObject({ frameStart: 4, frameEnd: 10 });
    expect(texts().find((a) => a.labelId === 'f')!.text).toBe('Dissecting the plane');
  });

  it('drops the question and the mark with Escape', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    esc();
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    expect(screen.queryByTestId('text-asks-label')).toBeNull();
    press('2');
    expect(texts()[0]).toMatchObject({ frameNumber: 10 });
    expect(texts()[0]!.frameEnd).toBeUndefined();
  });

  it('drops the question on another frame, the mark staying for a new ]', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    act(() => usePlaybackStore.setState({ currentFrame: 12 }));
    expect(screen.queryByTestId('text-asks-label')).toBeNull();
    expect(screen.getByText('From frame 4 to 12: ] ends the stretch here')).toBeTruthy();
    expect(box().placeholder).toMatch(/^Write anything/);
  });

  it('makes a stretch on a video at a reduced frame rate, which is not separate frames', () => {
    usePlaybackStore.setState({ keyframes: [0, 4, 8, 10], keptOnly: true } as never);
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    box().blur();
    press(']');
    press('2');
    expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
  });

  // Windows reports AltGr as Ctrl+Alt; many European keyboards type ] with it.
  it('ends a stretch with ] typed with AltGr', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    box().blur();
    fireEvent.keyDown(document.body, {
      key: ']',
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
    });
    expect(document.activeElement).toBe(box());
    press('2');
    expect(texts()[0]).toMatchObject({ frameStart: 4, frameEnd: 10 });
  });

  it('spreads the text at the start of a stretch over all of it', () => {
    useAnnotationStore.setState({ annotations: [written({ frameNumber: 4 })] });
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    expect(box().value).toBe('');
    press(']');
    fireEvent.keyDown(box(), { key: '1' });
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ frameNumber: 4, frameStart: 4, frameEnd: 10 });
    expect(box().value).toBe('Dissecting the plane');
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    act(() => {
      useAnnotationStore.getState().undo();
    });
    expect(texts()[0]!.frameEnd).toBeUndefined();
  });

  it('spreads the text at the end of a stretch back over all of it', () => {
    useAnnotationStore.setState({ annotations: [written()] });
    useEditorUIStore.setState({ eventRangeStart: 3 });
    show();
    press(']');
    press('1');
    expect(texts()[0]).toMatchObject({ frameNumber: 3, frameStart: 3, frameEnd: 10 });
  });

  it('spreads a noted label even though Free text is chosen again by then', () => {
    useAnnotationStore.setState({
      annotations: [written({ frameNumber: 4, labelId: 'b', text: undefined })],
    });
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    press(']');
    press('2');
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 4, frameEnd: 10 });
  });

  it('ends a stretch from the flag in the toolbar too', () => {
    useAnnotationStore.setState({ annotations: [written({ frameNumber: 4 })] });
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    act(() => useEditorUIStore.getState().askTextRangeEnd());
    expect(screen.getByTestId('text-asks-label').textContent).toMatch(
      /^Frames 4 to 10: press a label's number, 1 to \d$/,
    );
    press('1');
    expect(texts()[0]).toMatchObject({ frameStart: 4, frameEnd: 10 });
  });

  it('keeps a spread text to its clip', () => {
    usePlaybackStore.setState({
      currentFrame: 420,
      clips: [
        [100, 199],
        [400, 449],
      ],
    } as never);
    useAnnotationStore.setState({ annotations: [written({ frameNumber: 150 })] });
    useEditorUIStore.setState({ eventRangeStart: 150 });
    show();
    press(']');
    press('1');
    expect(texts()[0]).toMatchObject({ frameStart: 150, frameEnd: 199 });
  });

  it('keeps a stretch to the clip being written on', () => {
    usePlaybackStore.setState({
      currentFrame: 420,
      clips: [
        [100, 199],
        [400, 449],
      ],
    } as never);
    useEditorUIStore.setState({ eventRangeStart: 150 });
    show();
    press(']');
    press('2');
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatchObject({ frameNumber: 400, frameStart: 400, frameEnd: 420 });
  });

  it('makes no stretch on a sample of separate frames', () => {
    usePlaybackStore.setState({ keyframes: [4, 10] } as never);
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    write('Here');
    expect(texts()[0]).toMatchObject({ frameNumber: 10 });
    expect(texts()[0]!.frameEnd).toBeUndefined();
    expect(screen.getByText('Frame 10')).toBeTruthy();
    useToastStore.setState({ toasts: [] });
    press(']');
    expect(useToastStore.getState().toasts[0]!.message).toMatch(/separate pictures/);
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });

  it('says what is missing when a stretch is ended before it was started', () => {
    show();
    box().blur();
    press(']');
    expect(texts()).toHaveLength(0);
    expect(document.activeElement).not.toBe(box());
  });

  it('takes [ and ] as flags in an empty box, and types them into a box with text', () => {
    show();
    fireEvent.keyDown(box(), { key: '[' });
    expect(useEditorUIStore.getState().eventRangeStart).toBe(10);
    write('Some words');
    useEditorUIStore.setState({ eventRangeStart: null });
    fireEvent.keyDown(box(), { key: '[' });
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });

  it('keeps a marked start on leaving the box with Enter, and Escape drops it', () => {
    useAnnotationStore.setState({ annotations: [written()] });
    useEditorUIStore.setState({ eventRangeStart: 4 });
    show();
    write('Changed');
    enter();
    expect(useEditorUIStore.getState().eventRangeStart).toBe(4);
    box().focus();
    esc();
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });

  it('shows a text over a stretch on each of its frames', () => {
    useAnnotationStore.setState({
      annotations: [written({ frameNumber: 5, frameStart: 5, frameEnd: 20 })],
    });
    show();
    expect(box().value).toBe('Dissecting the plane');
  });

  it('leaves another person’s text alone and shows it', () => {
    useAnnotationStore.setState({ annotations: [written({ createdById: 'other' })] });
    show();
    expect(box().value).toBe('');
    expect(screen.getByText('Dissecting the plane')).toBeTruthy();
    write('Mine');
    expect(texts().map((a) => a.text)).toEqual(['Dissecting the plane', 'Mine']);
  });

  it('can select a second text of a label on a frame, which the final set may have', () => {
    useAnnotationStore.setState({
      finalLayer: true,
      annotations: [
        written({ id: 'f1', isFinal: true, text: 'Moderate' }),
        written({ id: 'f2', isFinal: true, text: 'Heavy' }),
      ],
    });
    show();
    expect(box().value).toBe('Moderate');
    fireEvent.click(screen.getByRole('button', { name: /Heavy/ }));
    expect(box().value).toBe('Heavy');
    write('Heavy, near the hook');
    expect(texts().map((a) => a.text)).toEqual(['Moderate', 'Heavy, near the hook']);
  });

  // A pick belongs to its frame: coming back to the frame starts again on the label's first text.
  it('forgets a text picked on a frame once the frame changes', () => {
    useAnnotationStore.setState({
      finalLayer: true,
      annotations: [
        written({ id: 'f1', isFinal: true, text: 'Moderate', frameStart: 10, frameEnd: 11 }),
        written({ id: 'f2', isFinal: true, text: 'Heavy', frameStart: 10, frameEnd: 11 }),
      ],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: /Heavy/ }));
    expect(box().value).toBe('Heavy');
    act(() => usePlaybackStore.setState({ currentFrame: 11 }));
    expect(box().value).toBe('Moderate');
    act(() => usePlaybackStore.setState({ currentFrame: 10 }));
    expect(box().value).toBe('Moderate');
  });

  it('takes no writing while read-only, says why, and keeps the keys for moving', () => {
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyTransient: false,
      readOnlyMessage: 'Under review.',
    });
    show();
    expect(box().readOnly).toBe(true);
    expect(box().disabled).toBe(false);
    expect(box().placeholder).toBe('Under review.');
    expect(document.activeElement).not.toBe(box());
  });

  it('focuses the box during the brief read-only lock while a frame loads', () => {
    useAnnotationStore.setState({ readOnly: true, readOnlyTransient: true });
    show();
    expect(document.activeElement).toBe(box());
  });

  it('saves with Ctrl+S from the box, instead of the browser offering to', () => {
    const save = vi.fn();
    show(LABELS, save);
    write('Saved');
    const event = new KeyboardEvent('keydown', {
      key: 's',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      box().dispatchEvent(event);
    });
    expect(save).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it('moves to the next frame with Tab and stays in the box, to go on writing', () => {
    show();
    write('On ten  ');
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(usePlaybackStore.getState().currentFrame).toBe(11);
    expect(document.activeElement).toBe(box());
    expect(texts()[0]!.text).toBe('On ten');
    write('On eleven');
    fireEvent.keyDown(box(), { key: 'Tab', shiftKey: true });
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
    expect(box().value).toBe('On ten');
  });

  it('moves with Tab outside the box as well', () => {
    show();
    box().blur();
    press('Tab');
    expect(usePlaybackStore.getState().currentFrame).toBe(11);
  });

  it('pauses the video to write on the frame on screen', () => {
    show();
    box().blur();
    usePlaybackStore.setState({ isPlaying: true });
    press('Enter');
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
  });

  it('keeps the placeholder hint short', () => {
    show();
    expect(box().placeholder).not.toMatch(/Esc/);
    expect(box().placeholder).toMatch(/Tab goes to the next frame/);
  });

  it('comes back to the box with Enter', () => {
    show();
    box().blur();
    press('Enter');
    expect(document.activeElement).toBe(box());
  });

  it('takes the focus back after the frame number field, so letters are text again', () => {
    show();
    box().blur();
    act(() => useEditorUIStore.getState().askTextBox());
    expect(document.activeElement).toBe(box());
  });

  it('leaves the focus alone after the frame number field on a read-only sample', () => {
    useAnnotationStore.setState({ readOnly: true, readOnlyTransient: false });
    show();
    act(() => useEditorUIStore.getState().askTextBox());
    expect(document.activeElement).not.toBe(box());
  });

  describe('edge cases', () => {
    const blood = (over: Partial<EditorAnnotation> = {}) =>
      written({ id: 'b1', labelId: 'b', labelName: 'Blood', text: undefined, ...over });
    const warned = () =>
      useToastStore
        .getState()
        .toasts.map((t) => t.message)
        .join(' ');

    beforeEach(() => useToastStore.setState({ toasts: [] }));

    it('undoes with Escape a text that ends in a space', () => {
      useAnnotationStore.setState({ annotations: [written({ text: 'old' })] });
      show();
      write('old more ');
      esc();
      expect(texts()[0]!.text).toBe('old');
    });

    it('takes [ as the flag in the box of a label just noted', () => {
      show();
      box().blur();
      press('2');
      fireEvent.keyDown(box(), { key: '[' });
      expect(useEditorUIStore.getState().eventRangeStart).toBe(10);
      expect(texts()[0]!.text).toBeUndefined();
    });

    it('notes a label once when its number key repeats', () => {
      show();
      box().blur();
      press('2');
      for (let i = 0; i < 3; i++) fireEvent.keyDown(box(), { key: '2', repeat: true });
      fireEvent.keyDown(document.body, { key: '2', repeat: true });
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ labelId: 'b' });
    });

    it('goes back to the box with Enter on a button clicked last', () => {
      show();
      const button = document.createElement('button');
      document.body.appendChild(button);
      button.focus();
      expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(false);
      expect(document.activeElement).toBe(box());
      button.remove();
    });

    it('takes the numbers from the speed list as labels, not speeds', () => {
      show();
      const list = document.createElement('select');
      document.body.appendChild(list);
      list.focus();
      expect(fireEvent.keyDown(list, { key: '2' })).toBe(false);
      expect(texts()[0]).toMatchObject({ labelId: 'b' });
      list.remove();
    });

    it('extends a label noted on the first frame when its number ends the stretch', () => {
      show();
      box().blur();
      press('2');
      // [ is the editor's shortcut (useEditorShortcuts), not the bar's.
      act(() => useEditorUIStore.getState().setEventRangeStart(10));
      act(() => usePlaybackStore.setState({ currentFrame: 20 }));
      press('2');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 10, frameEnd: 20 });
      expect(document.activeElement).toBe(box());
    });

    it('makes clearing the details one undo step, which Escape also undoes', () => {
      useAnnotationStore.setState({ annotations: [blood({ text: 'heavy' })] });
      show();
      fireEvent.click(screen.getByRole('button', { name: /^2\s*Blood/ }));
      write('');
      expect(texts()[0]!.text).toBeUndefined();
      act(() => {
        useAnnotationStore.getState().undo();
      });
      expect(texts()[0]!.text).toBe('heavy');
      fireEvent.click(screen.getByRole('button', { name: /^2\s*Blood/ }));
      write('');
      esc();
      expect(texts()[0]!.text).toBe('heavy');
    });

    it('does not remove a whole stretch when its number is pressed on one frame', () => {
      useAnnotationStore.setState({
        annotations: [blood({ frameNumber: 5, frameStart: 5, frameEnd: 20 })],
      });
      show();
      box().blur();
      press('2');
      expect(texts()).toHaveLength(1);
      expect(warned()).toMatch(/Delete across frames/);
    });

    it('does not spread a text over another of its label', () => {
      useAnnotationStore.setState({
        annotations: [written({ text: 'a' }), written({ id: 't2', text: 'b', frameNumber: 20 })],
      });
      usePlaybackStore.setState({ currentFrame: 20 } as never);
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      box().blur();
      press(']');
      press('1');
      expect(texts()[0]!.frameEnd).toBeUndefined();
      expect(warned()).toMatch(/another Free text in that stretch, on frame 20/);
    });

    it('writes on this frame only when the stretch already has a text of the label', () => {
      useAnnotationStore.setState({ annotations: [written({ text: 'a', frameNumber: 8 })] });
      usePlaybackStore.setState({ currentFrame: 12 } as never);
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      press(']');
      press('1');
      write('new');
      const made = texts().find((a) => a.text === 'new')!;
      expect([made.frameNumber, made.frameEnd]).toEqual([12, undefined]);
      expect(warned()).toMatch(/frame 8, in the stretch marked, already has a Free text/);
      expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    });

    it('extends a text of the label that covers the first frame of the stretch', () => {
      useAnnotationStore.setState({
        annotations: [written({ text: 'a', frameNumber: 2, frameStart: 2, frameEnd: 6 })],
      });
      usePlaybackStore.setState({ currentFrame: 12 } as never);
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      press(']');
      press('1');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ text: 'a', frameStart: 2, frameEnd: 12 });
      expect(box().value).toBe('a');
    });

    it('ends a stretch with a label, whatever else is written on its frames', () => {
      useAnnotationStore.setState({ annotations: [written({ text: 'incision' })] });
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      box().blur();
      act(() => usePlaybackStore.setState({ currentFrame: 20 }));
      press('2');
      const blood = texts().find((a) => a.labelId === 'b')!;
      expect([blood.frameStart, blood.frameEnd]).toEqual([10, 20]);
      expect(texts().find((a) => a.text === 'incision')!.frameEnd).toBeUndefined();
    });

    it('makes a stretch with its number at the other end, as in Events mode', () => {
      useEditorUIStore.setState({ eventRangeStart: 10 });
      show();
      box().blur();
      act(() => usePlaybackStore.setState({ currentFrame: 30 }));
      press('2');
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toMatchObject({ labelId: 'b', frameStart: 10, frameEnd: 30 });
      expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    });

    it('announces the stretch when a mark makes a new text cover several frames', () => {
      useEditorUIStore.setState({ eventRangeStart: 4 });
      show();
      press(']');
      press('1');
      write('A while');
      expect(texts()[0]).toMatchObject({ frameStart: 4, frameEnd: 10 });
      expect(warned()).toMatch(/Free text over frames 4 to 10/);
    });

    it('steps through the keyframes of a sampled sample with Tab', () => {
      usePlaybackStore.setState({ keyframes: [10, 50, 90], totalFrames: 100 } as never);
      show();
      fireEvent.keyDown(box(), { key: 'Tab' });
      expect(usePlaybackStore.getState().currentFrame).toBe(50);
    });

    it('keeps Free text first after it is renamed', () => {
      const renamed = { ...FREE, name: 'Notes', free_text: true };
      show([label('b', 'Blood'), renamed, label('q', 'Quality')]);
      const names = screen.getAllByRole('button').map((b) => b.textContent);
      expect(names.slice(0, 3)).toEqual([
        expect.stringMatching(/^1.*Notes/),
        expect.stringMatching(/^2.*Blood/),
        expect.stringMatching(/^3.*Quality/),
      ]);
    });
  });
});
