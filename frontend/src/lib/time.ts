/**
 * Duration formatting: the one place that turns seconds into UI text.
 * Five formats, five functions; pick by context:
 *
 *   formatDurationShort(8040)     -> "2h 14m"   (dashboards, table cells;
 *                                    119 -> "1m 59s", 45 -> "45s")
 *   formatDurationDetailed(8045)  -> "2h 14m 5s" (per-person stats)
 *   formatClock(187)              -> "3:07"      (video-style timestamps)
 *   formatElapsed(187)            -> "3m 07s"    (live counters)
 *   formatRemaining(187)          -> "about 3 minutes" (estimates)
 */

/** Whole hours, minutes and seconds, the total rounded first so that the
 *  seconds never read 60. */
function splitSeconds(secs: number): { h: number; m: number; s: number } {
  const total = Math.round(secs);
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}

/** Compact duration for dashboards; zero/absent renders as a dash placeholder.
 *  Under a minute in seconds ("45s"), under an hour in minutes and seconds
 *  ("1m 59s"), then hours and minutes. */
export function formatDurationShort(secs: number): string {
  if (!secs || secs === 0) return '–';
  const { h, m, s } = splitSeconds(secs);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/** Like formatDurationShort but keeps seconds; for per-person time accounting. */
export function formatDurationDetailed(secs: number): string {
  if (!secs || secs === 0) return '–';
  const { h, m, s } = splitSeconds(secs);
  if (h > 0) return m > 0 ? `${h}h ${m}m ${s}s` : `${h}h ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Video-style M:SS (no hour rollover; minutes keep counting). */
export function formatClock(secs: number): string {
  return `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
}

/** Live-elapsed counter, "3m 07s". */
export function formatElapsed(secs: number): string {
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
}

/** An estimate of time left, rounded to a precision that suits a guess.
 *
 *  Deliberately coarser than the other formatters: an estimate shown to the
 *  second looks more exact than it is, and this one is extrapolated from an
 *  average pace that can change within the next minute. "about 20 minutes" may
 *  be off by two minutes and still be a fair estimate. */
export function formatRemaining(secs: number): string {
  if (secs < 60) return 'less than a minute';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `about ${mins} minute${mins === 1 ? '' : 's'}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `about ${h}h ${m}m` : `about ${h} hour${h === 1 ? '' : 's'}`;
}

/** "Jul 21, 2026", the standard dashboard date. Locale-aware (no hardcoded
 *  'en-US'), short month so tables stay compact. */
export function formatDate(value: string | number | Date): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/** "2026-11-25", the day in the browser's time zone, for file names. The UTC
 *  date would be tomorrow's in the evening west of UTC. */
export function localDateStamp(at: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** formatDate for backend epoch-seconds timestamps (fine-tune metadata). */
export function formatEpochDate(seconds: number): string {
  return formatDate(seconds * 1000);
}

/** Date + time for save receipts and detail views. */
export function formatDateTime(value: string | number | Date): string {
  return new Date(value).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "10 Oct, 14:05" (in the browser's locale), for a recent moment mentioned in
 *  a sentence, where the year is obvious. */
export function formatDayTime(value: string | number | Date): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "July 21, 2026": the long-form date for detail panes and prose. */
export function formatDateLong(value: string | number | Date): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/** How long ago a moment was, coarsely: "just now", "12 min ago", "3 h ago",
 *  "5 days ago", then the date past 30 days. */
export function formatAgo(value: string | number | Date, now: number = Date.now()): string {
  const secs = Math.max(0, (now - new Date(value).getTime()) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
  const days = Math.floor(secs / 86400);
  if (days <= 30) return days === 1 ? 'yesterday' : `${days} days ago`;
  return formatDate(value);
}

/** Whole days since a moment. */
export function daysSince(value: string | number | Date, now: number = Date.now()): number {
  return Math.floor(Math.max(0, now - new Date(value).getTime()) / 86400000);
}
