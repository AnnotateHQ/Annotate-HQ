/**
 * The current frame of a video (or a canvas drawn like one) as a base64 JPEG,
 * at most `maxDimension` on its longest side.
 */
export function captureFrameAsBase64(
  videoElement: HTMLVideoElement,
  maxDimension?: number,
  refWidth?: number,
  refHeight?: number,
): string {
  const canvas = document.createElement('canvas');
  // Sized in the ANNOTATION coordinate space (refWidth/refHeight, the stable
  // videoSize), not the live HLS rendition: with adaptive streaming
  // videoElement.videoWidth follows whatever quality is loaded, which would
  // shift prompt and mask coordinates when HLS switches level mid-capture.
  // drawImage scales the current frame to fill.
  let width = refWidth ?? videoElement.videoWidth;
  let height = refHeight ?? videoElement.videoHeight;

  if (maxDimension && (width > maxDimension || height > maxDimension)) {
    const scale = maxDimension / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.drawImage(videoElement, 0, 0, width, height);
  // toDataURL always yields "data:image/jpeg;base64,<payload>".
  return canvas.toDataURL('image/jpeg', 0.8).split(',')[1] ?? '';
}
