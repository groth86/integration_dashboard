/**
 * Turns "column X does not exist" / "relation Y does not exist" into something
 * an admin can act on.
 *
 * This is the failure you get when the code is deployed but the database has
 * not been migrated, and on its own it surfaces as an unexplained 500 — which
 * is indistinguishable from the feature simply being broken.
 */

const MISSING_COLUMN = /column "?([a-z0-9_.]+)"? does not exist/i;
const MISSING_RELATION = /relation "?([a-z0-9_.]+)"? does not exist/i;

export function describeDbError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);

  const col = msg.match(MISSING_COLUMN);
  if (col) {
    return `The database is missing the column "${col[1]}" — it needs the latest migration. Run: npm run db:migrate`;
  }
  const rel = msg.match(MISSING_RELATION);
  if (rel) {
    return `The database is missing the table "${rel[1]}" — it needs the latest migration. Run: npm run db:migrate`;
  }
  return 'Unexpected database error. Check the server logs.';
}

/** True when the failure is a missing table or column. */
export function isSchemaDrift(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return MISSING_COLUMN.test(msg) || MISSING_RELATION.test(msg);
}
