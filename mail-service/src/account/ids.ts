/**
 * Which numbers the API speaks.
 *
 * Imported rows answer with — and are looked up by — the backend's id (their
 * `legacy_*` column), so a client holding ids from the backend keeps working
 * after the switch. Rows created here natively have ids from NATIVE_ID_START
 * up (migration 003 restarts the sequences there), far above any id the
 * backend issues, so the two can never be the same number.
 */
export const NATIVE_ID_START = 10_000_000;

/** The id the API shows for a row. */
export function exposeId(legacyId: number | null | undefined, id: number): number {
  return legacyId ?? id;
}

/**
 * Turn an id from a request into the column to match: a backend id for an
 * imported row, or the row's own id for a native one. Null for anything that
 * is not a positive integer.
 */
export function idLookup(
  raw: unknown,
  legacyColumn: string,
): { column: string; value: number } | null {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return null;
  return value >= NATIVE_ID_START ? { column: "id", value } : { column: legacyColumn, value };
}
