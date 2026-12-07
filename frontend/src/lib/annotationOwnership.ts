/**
 * Who an annotation belongs to.
 *
 * This one rule decides a great deal: what the canvas lets you reshape, what the
 * save sends, which layer a shape is drawn in, and, since reviewers correct by
 * drawing, whether editing something forks it into a correction. Keeping it in
 * one place means a change to what "mine" means is made once, not at every
 * call site.
 */

/** Anything with an author. Deliberately structural, so it accepts an
 *  EditorAnnotation, a server annotation, or a bare tag. */
interface Authored {
  createdById?: string | null;
}

/**
 * True if this annotation is the current user's to edit.
 *
 * An annotation with no author has been created locally and not yet saved, so it
 * is theirs by construction: the server stamps the author on the way in.
 */
export function isOwnAnnotation(ann: Authored, userId: string | undefined): boolean {
  return ann.createdById == null || ann.createdById === userId;
}

/**
 * Who an annotation belongs to, as one value that two annotations can be
 * compared by: the current user's id for their own work, saved or not, and the
 * author's id otherwise. Comparing the raw authors would split one person's
 * object in two as soon as a piece of it is new, because the unsaved piece has
 * no author yet while its saved siblings do.
 */
export function ownerKey(ann: Authored, userId: string | undefined): string | null {
  return isOwnAnnotation(ann, userId) ? (userId ?? null) : (ann.createdById ?? null);
}

/** True if this annotation belongs to somebody else. The exact complement. */
export function isOthersAnnotation(ann: Authored, userId: string | undefined): boolean {
  return !isOwnAnnotation(ann, userId);
}

/**
 * Split a sample's contributors into lanes, so overlapping work can be stacked
 * rather than drawn on top of itself.
 *
 * In review, two people often annotate the same frames. With one strip per
 * label for everyone, only the ranges drawn last would be visible, and a
 * reviewer's own events would disappear under the annotator's.
 *
 * Lane 0 is always the caller's own (and any unsaved) work, so "mine" is the
 * top strip whoever else is on the sample. Everyone else follows in a stable
 * order, so a lane never changes owner as annotations stream in.
 */
export function raterLanes(
  anns: readonly Authored[],
  userId: string | undefined,
): { laneOf: (ann: Authored) => number; laneCount: number } {
  const others = [
    ...new Set(
      anns.filter((a) => isOthersAnnotation(a, userId)).map((a) => a.createdById as string),
    ),
  ].sort();
  const lanes = new Map(others.map((id, i) => [id, i + 1]));
  return {
    laneOf: (ann) =>
      isOthersAnnotation(ann, userId) ? (lanes.get(ann.createdById as string) ?? 0) : 0,
    laneCount: others.length + 1,
  };
}
