/**
 * The words the UI uses for events. On a video they are events (a phase from
 * one moment to another). On a CT scan they are slice marks (a slice, or a
 * range of slices, marked with a label), which is the usual way to describe
 * them in radiology. Both are the same data: an event label over a range of
 * frames.
 */
export interface EventWords {
  /** The editor's mode. */
  mode: string;
  /** What a label of this kind is called (label, labels), and the kind itself
   *  (one, many). */
  label: string;
  labels: string;
  one: string;
  many: string;
  /** A marked range. */
  range: string;
}

const VIDEO: EventWords = {
  mode: 'Events',
  label: 'Event',
  labels: 'Event Labels',
  one: 'event',
  many: 'events',
  range: 'event range',
};

const SCAN: EventWords = {
  mode: 'Slice marks',
  label: 'Slice mark',
  labels: 'Slice Mark Labels',
  one: 'slice mark',
  many: 'slice marks',
  range: 'slice range',
};

export function eventWords(isScan: boolean): EventWords {
  return isScan ? SCAN : VIDEO;
}
