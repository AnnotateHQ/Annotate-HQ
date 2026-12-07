/**
 * Whether the page runs in Firefox (or a browser built on it), which the
 * platform does not support. After a seek, Firefox never shows the picture of
 * a video's keyframes (the first frame of each second) and shows the next
 * frame's picture instead. Its user agent contains "Firefox/".
 */
export function isFirefox(userAgent: string = navigator.userAgent): boolean {
  return userAgent.includes('Firefox/');
}
