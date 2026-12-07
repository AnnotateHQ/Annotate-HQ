import type { EditorAnnotation } from '@/stores/editor/types';
import { isOwnAnnotation } from './annotationOwnership';

/**
 * What the editor knows of the person's layer on the server: set by the load,
 * then brought up to date by each save. A save sends only what changed since
 * (lib/saveChanges) and may delete only rows the server is known to have.
 */
export interface SaveLedger {
  /** Ids known to be on the server: those loaded, then those each save
   *  returned. A save may delete only these (see saveAllAnnotations). */
  known: Set<string>;
  /** Their versions as last seen. They are sent with deletions, so the server
   *  refuses to delete a row changed elsewhere since, as it refuses an edit. */
  versions: Map<string, string>;
  /** Which of them are final-set rows: never sent nor deleted by a save while
   *  the person does not have the final set. */
  finalIds: Set<string>;
  /** Each known row as the server has it, to tell what changed since. */
  saved: Map<string, EditorAnnotation>;
  /** Ids sent in a save that failed: on the server if only the reply was
   *  lost, nowhere if the save itself failed. They are not added to `known`,
   *  because the server treats a known id it cannot find as deleted elsewhere.
   *  A deletion of one is still sent, so it takes effect in both cases. */
  maybeSaved: Set<string>;
}

export function emptyLedger(): SaveLedger {
  return {
    known: new Set(),
    versions: new Map(),
    finalIds: new Set(),
    saved: new Map(),
    maybeSaved: new Set(),
  };
}

/**
 * The ledger after a load. It lists only the person's own rows, since the
 * server ignores the others, and on a sample with many annotators the others
 * alone could exceed the limit on the list's length. While the signed-in user
 * is not known yet, it lists every row.
 */
export function ledgerFromLoad(
  rows: readonly EditorAnnotation[],
  userId: string | undefined,
): SaveLedger {
  const own = rows.filter((a) => !userId || isOwnAnnotation(a, userId));
  return {
    known: new Set(own.map((a) => a.id)),
    versions: new Map(
      own.filter((a) => a.serverUpdatedAt).map((a) => [a.id, a.serverUpdatedAt as string]),
    ),
    finalIds: new Set(own.filter((a) => a.isFinal).map((a) => a.id)),
    saved: new Map(own.map((a) => [a.id, a])),
    maybeSaved: new Set(),
  };
}

/** Forgets an id that was deleted on the server or replaced by a new id. */
export function forgetId(ledger: SaveLedger, id: string): void {
  ledger.known.delete(id);
  ledger.versions.delete(id);
  ledger.finalIds.delete(id);
  ledger.saved.delete(id);
  ledger.maybeSaved.delete(id);
}

/** Records a row a save stored, under the server's id and at its version. */
export function recordStored(
  ledger: SaveLedger,
  row: { id: string; updated_at: string; is_final?: boolean | null },
): void {
  ledger.known.add(row.id);
  ledger.versions.set(row.id, row.updated_at);
  if (row.is_final) ledger.finalIds.add(row.id);
}

/** The versions of the rows a save deletes, as last seen. */
export function versionsOf(ledger: SaveLedger, ids: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    ids
      .filter((id) => ledger.versions.has(id))
      .map((id) => [id, ledger.versions.get(id) as string]),
  );
}
