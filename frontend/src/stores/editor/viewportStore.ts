import { create } from 'zustand';
import type { ColorByMode } from './types';

interface ViewportState {
  zoom: number;
  setZoom: (z: number) => void;
  stagePosition: { x: number; y: number };
  setStagePosition: (pos: { x: number; y: number }) => void;
  videoSize: { width: number; height: number };
  setVideoSize: (size: { width: number; height: number }) => void;

  brightness: number;
  setBrightness: (v: number) => void;
  contrast: number;
  setContrast: (v: number) => void;
  labelOpacity: number;
  setLabelOpacity: (v: number) => void;
  showLabelNames: boolean;
  setShowLabelNames: (v: boolean) => void;
  colorBy: ColorByMode;
  setColorBy: (mode: ColorByMode) => void;
  /** Back to the whole picture, fitted and centred, for a new sample. */
  resetForSample: () => void;
}

export const useViewportStore = create<ViewportState>((set) => ({
  zoom: 1,
  setZoom: (z) => set({ zoom: Math.min(Math.max(z, 0.1), 10) }),
  stagePosition: { x: 0, y: 0 },
  setStagePosition: (pos) => set({ stagePosition: pos }),
  videoSize: { width: 1920, height: 1080 },
  setVideoSize: (size) => set({ videoSize: size }),

  brightness: 100,
  setBrightness: (v) => set({ brightness: v }),
  contrast: 100,
  setContrast: (v) => set({ contrast: v }),
  labelOpacity: 50,
  setLabelOpacity: (v) => set({ labelOpacity: v }),
  // Off by default because label chips clutter the frame; the user can turn
  // them on.
  showLabelNames: false,
  setShowLabelNames: (v) => set({ showLabelNames: v }),
  colorBy: 'label',
  setColorBy: (mode) => set({ colorBy: mode }),
  resetForSample: () => set({ zoom: 1, stagePosition: { x: 0, y: 0 } }),
}));
