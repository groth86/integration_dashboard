// No 'server-only' guard here: this module is shared with the CLI jobs
// (npm run wms:check), where that import throws because it is resolved
// outside the Next bundler.
import { decryptSecret } from '@/lib/secrets';
import type { AccountWmsConfig } from '@/db/schema';

/**
 * CloudX (WMS) client.
 *
 * Asks CloudX once per account which pick tickets are *currently* sitting in
 * "Imported with Errors", rather than querying each record in turn. That is
 * both far cheaper (one call instead of hundreds) and the only reliable way to
 * clear records: anything we have flagged that is absent from the response has,
 * by definition, been resolved.
 *
 * The response shape is not yet known, so the path to the array and the field
 * holding the order reference are per-account configuration.
 */

type TokenCacheEntry = { token: string; expiresAt: number };

// Process-local: a short-lived token in memory is fine, and the cache simply
// misses on a cold start.
const tokenCache = new Map<number, TokenCacheEntry>();
const TOKEN_SAFETY_MS = 30_000;
const MAX_PAGES = 50; // stop runaway paging on a misbehaving endpoint

export class WmsConfigError extends Error {}

function requireField(value: string | null | undefined, field: string): string {
  if (!value || !value.trim()) {
    throw new WmsConfigError(`CloudX ${field} is not configured for this account`);
  }
  return value.trim();
}

/** Follow a dot-path into parsed JSON. An empty path returns the root. */
export function dig(obj: unknown, path: string): unknown {
  if (!path) return obj;
  return path.split('.').reduce<unknown>(
    (acc, key) =>
      acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined,
    obj,
  );
}

export function invalidateToken(accountId: number): void {
  tokenCache.delete(accountId);
}

async function getAccessToken(cfg: AccountWmsConfig, signal?: AbortSignal): Promise<string> {
  const cached = tokenCache.get(cfg.accountId);
  if (cached && cached.expiresAt > Date.now() + TOKEN_SAFETY_MS) return cached.token;

  const tokenUrl = requireField(cfg.tokenUrl, 'token URL');
  const clientId = requireField(cfg.clientId, 'client ID');
  const clientSecret = decryptSecret(requireField(cfg.clientSecret, 'client secret'));

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });
  if (cfg.scope) body.set('scope', cfg.scope);

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // Truncated deliberately — an auth error body can echo the credentials back.
    throw new Error(
      `Token request failed (${res.status} ${res.statusText})${text ? ': ' + text.slice(0, 120) : ''}`,
    );
  }

  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Token response did not include access_token');

  const ttlMs = (typeof json.expires_in === 'number' ? json.expires_in : 300) * 1000;
  tokenCache.set(cfg.accountId, { token: json.access_token, expiresAt: Date.now() + ttlMs });
  return json.access_token;
}

/** One authenticated GET, retrying once if a cached token has just expired. */
async function authedGet(cfg: AccountWmsConfig, url: string, signal: AbortSignal): Promise<Response> {
  let token = await getAccessToken(cfg, signal);
  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal,
  });
  if (res.status === 401) {
    invalidateToken(cfg.accountId);
    token = await getAccessToken(cfg, signal);
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal,
    });
  }
  return res;
}

/** Pull the array out of a response body using the configured path. */
function extractArray(payload: unknown, listPath: string | null): unknown[] | null {
  const target = dig(payload, listPath ?? '');
  return Array.isArray(target) ? target : null;
}

/** Read one item's order reference using the configured field name. */
function referenceOf(item: unknown, field: string): string | null {
  if (item === null || item === undefined) return null;
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  const v = dig(item, field);
  return v === null || v === undefined ? null : String(v).trim() || null;
}


/** CloudX's statusDetails, e.g. "Validation Failed:<br>-> Invalid Carrier Service",
 *  as plain text: "Invalid Carrier Service". */
function detailsOf(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const raw = dig(item, 'statusDetails') ?? dig(item, 'errorMessage') ?? dig(item, 'message');
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw
    .split(/<br\s*\/?>|\n+/i)
    .map((s) => s.replace(/<[^>]*>/g, '').replace(/^\s*->\s*/, '').trim())
    .filter((s) => s && !/^validation failed:?$/i.test(s));
  return (parts.length ? parts.join('; ') : raw.replace(/<[^>]*>/g, ' ').trim()).slice(0, 500);
}

/** yyyy-MM-ddTHH:mm:ss in UTC, the shape CloudX accepted in testing. */
function cloudxDate(d: Date): string {
  return d.toISOString().slice(0, 19);
}

/**
 * CloudX's imported-with-errors endpoint returns an EMPTY list unless it is
 * given startDate and endDate (verified 2026-12-29: no dates -> [], a 15-day
 * range -> both errored tickets). Add them unless the configured URL already
 * sets its own.
 */
export function withDateRange(url: string, since: Date, until: Date): string {
  const u = new URL(url);
  const has = (k: string) => [...u.searchParams.keys()].some((x) => x.toLowerCase() === k.toLowerCase());
  if (!has('startDate')) u.searchParams.set('startDate', cloudxDate(since));
  if (!has('endDate')) u.searchParams.set('endDate', cloudxDate(until));
  return u.toString();
}

/** CloudX rejects a date range over 14 days ("The date range must not exceed
 *  14 days", verified 2026-12-29 on statuses-by-date-import-status), so longer
 *  windows are split into 13-day pieces. */
const CHUNK_MS = 13 * 24 * 3_600_000;

function* chunks(since: Date, until: Date): Generator<[Date, Date]> {
  for (let t = since.getTime(); t < until.getTime(); t += CHUNK_MS) {
    yield [new Date(t), new Date(Math.min(t + CHUNK_MS, until.getTime()))];
  }
}

/**
 * CloudX's `created` is US Eastern local time with no offset
 * ("2026-12-25T00:03:21" for a ticket posted at 05:03 UTC). Convert it to a
 * real instant, daylight saving included.
 */
export function easternToUtc(local: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(local ?? '');
  if (!m) return null;
  const asIfUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
      .formatToParts(new Date(asIfUtc))
      .map((p) => [p.type, p.value]),
  );
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return new Date(asIfUtc + (asIfUtc - shown)); // add the zone's offset back
}

type ListItem = { ref: string; details: string | null; created: Date | null };

/**
 * GET a list endpoint over [since, until] in 13-day chunks, following
 * `next`-style pagination within each chunk. Any failure fails the whole call:
 * a partial list would wrongly clear the records it omitted.
 */
async function fetchItems(
  cfg: AccountWmsConfig,
  baseUrl: string,
  field: string,
  listPath: string | null,
  since: Date,
  until: Date,
  signal: AbortSignal,
): Promise<{ ok: true; items: ListItem[]; pages: number } | { ok: false; error: string }> {
  const items: ListItem[] = [];
  let pages = 0;
  for (const [from, to] of chunks(since, until)) {
    let url: string | null = withDateRange(baseUrl, from, to);
    let chunkPages = 0;
    while (url && chunkPages < MAX_PAGES) {
      const res: Response = await authedGet(cfg, url, signal);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { ok: false, error: `CloudX request failed (${res.status} ${res.statusText})${text ? ': ' + text.slice(0, 200) : ''}` };
      }
      const payload: unknown = await res.json();
      const list = extractArray(payload, listPath);
      if (!list) {
        return {
          ok: false,
          error: listPath
            ? `No array found at "${listPath}" in the response`
            : 'Response body is not an array — set the list path',
        };
      }
      chunkPages++;
      pages++;
      for (const item of list) {
        const ref = referenceOf(item, field);
        if (!ref) continue;
        const created = dig(item, 'created');
        items.push({ ref, details: detailsOf(item), created: typeof created === 'string' ? easternToUtc(created) : null });
      }
      // Common pagination shapes; absent means a single page.
      const next = dig(payload, 'next') ?? dig(payload, 'nextPageUrl') ?? dig(payload, 'links.next');
      url = typeof next === 'string' && next ? next : null;
    }
  }
  return { ok: true, items, pages };
}

export type ErrorListResult =
  | {
      ok: true;
      /** Imported with Errors, by reference, with CloudX's message where given. */
      errors: Map<string, string | null>;
      /** Pending Import for at least `pendingAfterMinutes`, by reference, with its created time (UTC). */
      pending: Map<string, { details: string | null; created: Date | null }>;
      raw: number;
      pages: number;
    }
  | { ok: false; error: string };

/**
 * Fetch every reference currently in "Imported with Errors", plus every
 * reference that has sat in "Pending Import" for at least
 * `pendingAfterMinutes` (CloudX accepted the API call but never finished
 * importing it, e.g. a Signifyd hold that was released but never picked up).
 *
 * The pending list comes from statuses-by-date-import-status on the same host
 * as the configured error-list URL.
 */
export async function fetchErrorList(
  cfg: AccountWmsConfig,
  opts: { timeoutMs?: number; since?: Date; pendingAfterMinutes?: number } = {},
): Promise<ErrorListResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
  try {
    const field = requireField(cfg.referenceField, 'order reference field');
    const errorListUrl = requireField(cfg.errorListUrl, 'error list URL');
    const since = opts.since ?? new Date(Date.now() - 30 * 24 * 3_600_000);
    // A day past now so CloudX reading the range as Eastern time cannot drop today's tickets.
    const until = new Date(Date.now() + 24 * 3_600_000);

    const errs = await fetchItems(cfg, errorListUrl, field, cfg.listPath, since, until, controller.signal);
    if (!errs.ok) return { ok: false, error: `Imported-with-errors list: ${errs.error}` };

    const pendingUrl = new URL('/api/pick-tickets/statuses-by-date-import-status', errorListUrl);
    pendingUrl.searchParams.set('OrderStatus', 'PendingImport');
    const pend = await fetchItems(cfg, pendingUrl.toString(), field, null, since, until, controller.signal);
    if (!pend.ok) return { ok: false, error: `Pending-import list: ${pend.error}` };

    const errors = new Map<string, string | null>();
    for (const i of errs.items) errors.set(i.ref, i.details);

    const cutoff = Date.now() - (opts.pendingAfterMinutes ?? 60) * 60_000;
    const pending = new Map<string, { details: string | null; created: Date | null }>();
    for (const i of pend.items) {
      if (errors.has(i.ref)) continue; // an error outranks pending
      // No created time: treat as old enough rather than hide it.
      if (i.created && i.created.getTime() > cutoff) continue;
      pending.set(i.ref, { details: i.details, created: i.created });
    }

    return { ok: true, errors, pending, raw: errs.items.length + pend.items.length, pages: errs.pages + pend.pages };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg === 'The operation was aborted.' ? 'Request timed out' : msg };
  } finally {
    clearTimeout(timer);
  }
}

export type ProbeResult =
  | {
      ok: true;
      sample: string;
      suggestedListPath: string | null;
      suggestedReferenceField: string | null;
      candidateFields: string[];
      itemCount: number | null;
    }
  | { ok: false; error: string };

/** Keys that look like an order reference, best guess first. */
const REFERENCE_HINTS = [
  'orderreference',
  'orderref',
  'pickticketnumber',
  'pickticketno',
  'pickticket',
  'ordernumber',
  'orderno',
  'reference',
  'externalid',
  'externalreference',
  'documentnumber',
  'id',
];

/** Find the first array in a body, returning its dot-path. */
function findArrayPath(value: unknown, path = '', depth = 0): string | null {
  if (depth > 4) return null;
  if (Array.isArray(value)) return path;
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const found = findArrayPath(v, path ? `${path}.${k}` : k, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Call the configured endpoint and return the raw body plus a guess at how to
 * read it. Exists so the mapping can be set up from the dashboard rather than
 * needing API docs or a separate HTTP client.
 */
export async function probeErrorList(
  cfg: AccountWmsConfig,
  opts: { timeoutMs?: number; maxChars?: number } = {},
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  try {
    const url = withDateRange(
      requireField(cfg.errorListUrl, 'error list URL'),
      new Date(Date.now() - 12 * 24 * 3_600_000),
      new Date(Date.now() + 24 * 3_600_000),
    );
    const res = await authedGet(cfg, url, controller.signal);
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `Request failed (${res.status} ${res.statusText}): ${text.slice(0, 300)}` };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, error: `Response was not JSON: ${text.slice(0, 300)}` };
    }

    const max = opts.maxChars ?? 4000;
    const pretty = JSON.stringify(payload, null, 2);
    const sample = pretty.length > max ? pretty.slice(0, max) + '\n… (truncated)' : pretty;

    const listPath = findArrayPath(payload);
    const items = listPath === null ? null : (dig(payload, listPath) as unknown[]);
    const first = items && items.length ? items[0] : null;

    let candidateFields: string[] = [];
    let suggestedReferenceField: string | null = null;
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      candidateFields = Object.keys(first as Record<string, unknown>);
      const lower = candidateFields.map((k) => [k, k.toLowerCase().replace(/[^a-z]/g, '')] as const);
      for (const hint of REFERENCE_HINTS) {
        const hit = lower.find(([, norm]) => norm === hint);
        if (hit) {
          suggestedReferenceField = hit[0];
          break;
        }
      }
      if (!suggestedReferenceField) {
        const partial = lower.find(([, norm]) => norm.includes('ref') || norm.includes('order'));
        suggestedReferenceField = partial ? partial[0] : null;
      }
    }

    return {
      ok: true,
      sample,
      suggestedListPath: listPath,
      suggestedReferenceField,
      candidateFields,
      itemCount: items ? items.length : null,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg === 'The operation was aborted.' ? 'Request timed out' : msg };
  } finally {
    clearTimeout(timer);
  }
}
