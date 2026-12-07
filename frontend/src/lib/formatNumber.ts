/** A count as the app shows it: "1,837". The UI is in English, so the separators are
 *  English ones whatever the browser's language, and two counts side by side never differ. */
export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}
