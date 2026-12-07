/**
 * A new random id (a version 4 UUID) for something made on the page: a shape,
 * a track, an AI session. crypto.randomUUID exists only on secure pages (https
 * or localhost), so a server opened over plain http from another computer
 * would fail on the first shape drawn; crypto.getRandomValues works on any page.
 */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
