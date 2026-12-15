// No 'server-only' guard here: this module is shared with the CLI jobs
// (npm run wms:check), where that import throws because it is resolved
// outside the Next bundler.
import { and, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/db';
import { accounts, accountWmsConfig, integrationRecords } from '@/db/schema';
import { fetchErrorList } from '@/lib/wmsClient';
import { getCheckIntervalMinutes } from '@/lib/settings';

/**
 * Reconciles dashboard records against CloudX's "imported with errors" list.
 *
 * The gap being closed: a sales order can pass the CloudX API — so the
 * dashboard records Success — and then fail CloudX's own data validation.
 * Operators only find out by opening a specific WMS screen.
 *
 * One call per account returns everything currently in error, and the set is
 * reconciled both ways:
 *   in the list     -> Imported with Errors
 *   flagged, absent -> back to Success (fixed in the WMS)
 */

export const IMPORTED_WITH_ERRORS = 'Imported with Errors';
export const SUCCESS = 'Success';

/** Records that failed at the API never reached the WMS, so they are not
 *  candidates — there is nothing for CloudX to report on. */
const CHECKABLE = [SUCCESS, IMPORTED_WITH_ERRORS];

export type SweepResult = {
  accountId: number;
  accountName: string;
  listed: number;     // references returned by CloudX
  flagged: number;    // Success -> Imported with Errors
  cleared: number;    // Imported with Errors -> Success
  unmatched: number;  // in the list but not found in the dashboard
  skipped?: boolean;  // not due yet
  message?: string;
};

export function parseCheckTypes(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function empty(account: { id: number; name: string }, message?: string): SweepResult {
  return {
    accountId: account.id,
    accountName: account.name,
    listed: 0,
    flagged: 0,
    cleared: 0,
    unmatched: 0,
    message,
  };
}

/**
 * Sweep one account. Returns counts rather than throwing, so one misconfigured
 * account cannot abort a run covering all of them.
 *
 * `force` bypasses the interval — used by the "run check now" button.
 */
export async function sweepAccount(
  account: { id: number; name: string },
  opts: { flagLookbackHours?: number; dryRun?: boolean; force?: boolean } = {},
): Promise<SweepResult> {
  const [cfg] = await db
    .select()
    .from(accountWmsConfig)
    .where(eq(accountWmsConfig.accountId, account.id));

  if (!cfg || !cfg.enabled) return empty(account, 'CloudX checking not enabled');

  const types = parseCheckTypes(cfg.checkTypes);
  if (!types.length) return empty(account, 'No integration types configured to check');

  // Respect the configured frequency. The cron only provides a heartbeat; how
  // often an account is actually polled is a dashboard setting.
  if (!opts.force) {
    const intervalMinutes = cfg.checkIntervalMinutes ?? (await getCheckIntervalMinutes());
    if (cfg.lastCheckedAt) {
      const dueAt = new Date(cfg.lastCheckedAt).getTime() + intervalMinutes * 60_000;
      if (Date.now() < dueAt) {
        return { ...empty(account, `Not due for another ${Math.ceil((dueAt - Date.now()) / 60000)} min`), skipped: true };
      }
    }
  }

  const list = await fetchErrorList(cfg);
  if (!list.ok) {
    await db
      .update(accountWmsConfig)
      .set({ lastCheckedAt: new Date(), lastError: list.error })
      .where(eq(accountWmsConfig.accountId, account.id));
    return empty(account, list.error);
  }

  const result = empty(account);
  result.listed = list.references.size;
  const refs = [...list.references];

  // --- flag: records CloudX says are in error -------------------------------
  // Matched by reference rather than by age. A lookback still bounds the query
  // so it stays cheap, but it is generous by default.
  const since = new Date(Date.now() - (opts.flagLookbackHours ?? 24 * 30) * 3_600_000);

  let matchedIds: number[] = [];
  if (refs.length) {
    const matches = await db
      .select({ id: integrationRecords.id, status: integrationRecords.status })
      .from(integrationRecords)
      .where(
        and(
          eq(integrationRecords.accountId, account.id),
          inArray(integrationRecords.integrationType, types),
          inArray(integrationRecords.status, CHECKABLE),
          inArray(integrationRecords.orderReference, refs),
          gte(integrationRecords.timestamp, since),
        ),
      );
    matchedIds = matches.map((m) => m.id);
    const toFlag = matches.filter((m) => m.status !== IMPORTED_WITH_ERRORS).map((m) => m.id);

    // References CloudX reported that we hold no record for. Usually an order
    // that never reached the dashboard, or an older one outside the window —
    // surfaced rather than silently dropped.
    result.unmatched = Math.max(0, refs.length - matches.length);

    if (toFlag.length && !opts.dryRun) {
      await db
        .update(integrationRecords)
        .set({ status: IMPORTED_WITH_ERRORS, responseDescription: 'CloudX: Imported with Errors' })
        .where(inArray(integrationRecords.id, toFlag));
    }
    result.flagged = toFlag.length;
  } else {
    result.unmatched = 0;
  }

  // --- clear: anything still flagged that CloudX no longer reports -----------
  // Deliberately not limited by age: a record left out of the window would
  // otherwise stay flagged forever after being fixed in the WMS.
  const clearConditions = [
    eq(integrationRecords.accountId, account.id),
    inArray(integrationRecords.integrationType, types),
    eq(integrationRecords.status, IMPORTED_WITH_ERRORS),
    isNotNull(integrationRecords.orderReference),
  ];
  if (matchedIds.length) {
    clearConditions.push(sql`${integrationRecords.id} not in ${matchedIds}`);
  }

  if (opts.dryRun) {
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(integrationRecords)
      .where(and(...clearConditions));
    result.cleared = n;
  } else {
    const cleared = await db
      .update(integrationRecords)
      .set({ status: SUCCESS, responseDescription: 'CloudX: resolved' })
      .where(and(...clearConditions))
      .returning({ id: integrationRecords.id });
    result.cleared = cleared.length;
  }

  if (!opts.dryRun) {
    await db
      .update(accountWmsConfig)
      .set({ lastCheckedAt: new Date(), lastError: null })
      .where(eq(accountWmsConfig.accountId, account.id));
  }

  return result;
}

/** Sweep every active account with CloudX checking switched on. */
export async function sweepAll(
  opts: { flagLookbackHours?: number; dryRun?: boolean; force?: boolean } = {},
): Promise<SweepResult[]> {
  const rows = await db
    .select({ id: accounts.id, name: accounts.name })
    .from(accounts)
    .innerJoin(accountWmsConfig, eq(accountWmsConfig.accountId, accounts.id))
    .where(and(eq(accounts.isActive, true), eq(accountWmsConfig.enabled, true)))
    .orderBy(accounts.name);

  const results: SweepResult[] = [];
  for (const a of rows) results.push(await sweepAccount(a, opts));
  return results;
}
