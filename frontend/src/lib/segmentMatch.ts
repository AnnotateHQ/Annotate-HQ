/**
 * Which TotalSegmentator structures a label stands for, judged from its name:
 * the same name ("Liver" is liver), both sides of a paired organ ("Kidney" is
 * kidney_left and kidney_right), a plural ("Kidneys"), or a common name for a
 * TotalSegmentator term ("Lung" is the five lobes, "Bladder" is
 * urinary_bladder). When unsure it returns nothing, and the person chooses.
 */

const SYNONYMS: Record<string, string[]> = {
  lung: [
    'lung_upper_lobe_left',
    'lung_lower_lobe_left',
    'lung_upper_lobe_right',
    'lung_middle_lobe_right',
    'lung_lower_lobe_right',
  ],
  left_lung: ['lung_upper_lobe_left', 'lung_lower_lobe_left'],
  right_lung: ['lung_upper_lobe_right', 'lung_middle_lobe_right', 'lung_lower_lobe_right'],
  bladder: ['urinary_bladder'],
  gall_bladder: ['gallbladder'],
  ivc: ['inferior_vena_cava'],
  svc: ['superior_vena_cava'],
  portal_vein: ['portal_vein_and_splenic_vein'],
  small_intestine: ['small_bowel'],
  large_intestine: ['colon'],
  thyroid: ['thyroid_gland'],
  adrenal: ['adrenal_gland_left', 'adrenal_gland_right'],
};

const norm = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

function byName(n: string, known: Set<string>): string[] {
  if (known.has(n)) return [n];
  const sides = [`${n}_left`, `${n}_right`].filter((s) => known.has(s));
  if (sides.length) return sides;
  // "Left kidney" in TotalSegmentator's word order: kidney_left.
  const m = /^(left|right)_(.+)$/.exec(n);
  if (m && known.has(`${m[2]}_${m[1]}`)) return [`${m[2]}_${m[1]}`];
  return (SYNONYMS[n] ?? []).filter((s) => known.has(s));
}

export function matchStructures(label: string, structures: string[]): string[] {
  const known = new Set(structures);
  const n = norm(label);
  if (!n) return [];
  const found = byName(n, known);
  if (found.length || !n.endsWith('s')) return found;
  return byName(n.slice(0, -1), known);
}

/** A structure's name for people: "kidney_left" is "Kidney left". */
export function structureName(structure: string): string {
  const words = structure.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
