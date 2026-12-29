// No 'server-only' guard here: this module is shared with the CLI jobs
// (npm run wms:check), where that import throws because it is resolved
// outside the Next bundler.
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { appSettings } from '@/db/schema';

/**
 * App-wide settings an admin can change without a deploy.
 *
 * Deliberately a key/value table: these are a handful of operational dials, not
 * a domain model, and adding one should not mean another migration.
 */

export const SETTING_KEYS = {
  wmsCheckIntervalMinutes: 'wms.checkIntervalMinutes',
  wmsPendingAfterMinutes: 'wms.pendingAfterMinutes',
} as const;

export const DEFAULTS: Record<string, string> = {
  [SETTING_KEYS.wmsCheckIntervalMinutes]: '15',
  // A ticket still in CloudX "Pending Import" after this long is flagged.
  [SETTING_KEYS.wmsPendingAfterMinutes]: '60',
};

/** Bounds, so a typo cannot hammer CloudX or effectively disable checking. */
export const INTERVAL_MIN = 1;
export const INTERVAL_MAX = 1440;

export async function getSetting(key: string): Promise<string> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key));
  return row?.value ?? DEFAULTS[key] ?? '';
}

export async function getAllSettings(): Promise<Record<string, string>> {
  const rows = await db.select().from(appSettings);
  const out: Record<string, string> = { ...DEFAULTS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db
    .insert(appSettings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

/** Global polling interval, clamped to the supported range. */
export async function getCheckIntervalMinutes(): Promise<number> {
  const raw = Number(await getSetting(SETTING_KEYS.wmsCheckIntervalMinutes));
  if (!Number.isFinite(raw)) return Number(DEFAULTS[SETTING_KEYS.wmsCheckIntervalMinutes]);
  return Math.min(INTERVAL_MAX, Math.max(INTERVAL_MIN, Math.round(raw)));
}

/** How long a ticket may sit in CloudX "Pending Import" before it is flagged. */
export async function getPendingAfterMinutes(): Promise<number> {
  const raw = Number(await getSetting(SETTING_KEYS.wmsPendingAfterMinutes));
  if (!Number.isFinite(raw)) return Number(DEFAULTS[SETTING_KEYS.wmsPendingAfterMinutes]);
  return Math.min(INTERVAL_MAX, Math.max(INTERVAL_MIN, Math.round(raw)));
}
