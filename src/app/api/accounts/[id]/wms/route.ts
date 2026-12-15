import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { accounts, accountWmsConfig } from '@/db/schema';
import { getSession } from '@/lib/auth';
import { encryptSecret, secretsKeyAvailable } from '@/lib/secrets';
import { sweepAccount } from '@/lib/wmsSweep';
import { probeErrorList } from '@/lib/wmsClient';
import { getCheckIntervalMinutes, INTERVAL_MIN, INTERVAL_MAX } from '@/lib/settings';
import { describeDbError, isSchemaDrift } from '@/lib/dbErrors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function requireAdmin() {
  const session = await getSession();
  return session && session.role === 'admin' ? session : null;
}

async function loadAccount(idRaw: string) {
  const accountId = Number(idRaw);
  if (!Number.isInteger(accountId)) return null;
  const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  return account ?? null;
}

/**
 * GET — current CloudX settings.
 *
 * The client secret is never returned, only whether one is stored. There is no
 * legitimate reason for the browser to hold a customer's WMS credential.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const account = await loadAccount((await params).id);
  if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });

  let cfg;
  let globalIntervalMinutes: number;
  try {
    [cfg] = await db
      .select()
      .from(accountWmsConfig)
      .where(eq(accountWmsConfig.accountId, account.id));
    globalIntervalMinutes = await getCheckIntervalMinutes();
  } catch (e) {
    // Most likely the code is ahead of the database.
    console.error('[wms] settings load failed:', e);
    return NextResponse.json(
      { error: isSchemaDrift(e) ? describeDbError(e) : 'Could not load CloudX settings.' },
      { status: 500 },
    );
  }

  return NextResponse.json({
    accountId: account.id,
    enabled: cfg?.enabled ?? false,
    tokenUrl: cfg?.tokenUrl ?? '',
    clientId: cfg?.clientId ?? '',
    hasClientSecret: Boolean(cfg?.clientSecret),
    scope: cfg?.scope ?? '',
    errorListUrl: cfg?.errorListUrl ?? '',
    listPath: cfg?.listPath ?? '',
    referenceField: cfg?.referenceField ?? '',
    checkTypes: cfg?.checkTypes ?? 'Pick Ticket',
    checkIntervalMinutes: cfg?.checkIntervalMinutes ?? null,
    globalIntervalMinutes,
    lastCheckedAt: cfg?.lastCheckedAt ?? null,
    lastError: cfg?.lastError ?? null,
    encryptionReady: secretsKeyAvailable(),
  });
}

/** PUT — save settings. Omit clientSecret to keep the stored one. */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const account = await loadAccount((await params).id);
  if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const enabled = body.enabled === true;
  const tokenUrl = str(body.tokenUrl);
  const clientId = str(body.clientId);
  const scope = str(body.scope);
  const errorListUrl = str(body.errorListUrl);
  const listPath = str(body.listPath);
  const referenceField = str(body.referenceField);
  const checkTypes = str(body.checkTypes) || 'Pick Ticket';
  const newSecret = typeof body.clientSecret === 'string' ? body.clientSecret : '';

  let checkIntervalMinutes: number | null = null;
  if (body.checkIntervalMinutes !== null && body.checkIntervalMinutes !== undefined && body.checkIntervalMinutes !== '') {
    const n = Number(body.checkIntervalMinutes);
    if (!Number.isFinite(n) || n < INTERVAL_MIN || n > INTERVAL_MAX) {
      return NextResponse.json(
        { error: `Interval override must be between ${INTERVAL_MIN} and ${INTERVAL_MAX} minutes` },
        { status: 400 },
      );
    }
    checkIntervalMinutes = Math.round(n);
  }

  const [existing] = await db
    .select()
    .from(accountWmsConfig)
    .where(eq(accountWmsConfig.accountId, account.id));

  // These are called from the server, not the browser, so a path alone has
  // nothing to resolve against — fetch() rejects it outright. Catch it here
  // rather than at the next scheduled run.
  for (const [label, value] of [
    ['Token URL', tokenUrl],
    ['Imported-with-errors endpoint', errorListUrl],
  ] as const) {
    if (value && !/^https?:\/\//i.test(value)) {
      return NextResponse.json(
        { error: `${label} must be a full URL including https:// — "${value}" is only a path.` },
        { status: 400 },
      );
    }
  }

  // Only validate hard when switching on — partial settings can be saved as a
  // draft while details are still being chased from CloudX.
  if (enabled) {
    const missing: string[] = [];
    if (!tokenUrl) missing.push('token URL');
    if (!clientId) missing.push('client ID');
    if (!newSecret && !existing?.clientSecret) missing.push('client secret');
    if (!errorListUrl) missing.push('error list URL');
    if (!referenceField) missing.push('order reference field');
    if (missing.length) {
      return NextResponse.json(
        { error: `Cannot enable checking — missing: ${missing.join(', ')}` },
        { status: 400 },
      );
    }
  }

  let sealed = existing?.clientSecret ?? null;
  if (newSecret) {
    if (!secretsKeyAvailable()) {
      return NextResponse.json(
        { error: 'CREDENTIALS_KEY is not configured on the server, so secrets cannot be stored' },
        { status: 503 },
      );
    }
    sealed = encryptSecret(newSecret);
  }

  const values = {
    accountId: account.id,
    enabled,
    tokenUrl: tokenUrl || null,
    clientId: clientId || null,
    clientSecret: sealed,
    scope: scope || null,
    errorListUrl: errorListUrl || null,
    listPath: listPath || null,
    referenceField: referenceField || null,
    checkTypes,
    checkIntervalMinutes,
    updatedAt: new Date(),
  };

  await db
    .insert(accountWmsConfig)
    .values(values)
    .onConflictDoUpdate({ target: accountWmsConfig.accountId, set: values });

  return NextResponse.json({ ok: true, hasClientSecret: Boolean(sealed) });
}

/**
 * POST — ?probe=1 fetches a raw sample and suggests how to read it;
 * otherwise runs a check for this account immediately, ignoring the interval.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const account = await loadAccount((await params).id);
  if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });

  if (new URL(req.url).searchParams.get('probe') === '1') {
    const [cfg] = await db
      .select()
      .from(accountWmsConfig)
      .where(eq(accountWmsConfig.accountId, account.id));
    if (!cfg) {
      return NextResponse.json({ ok: false, error: 'Save the CloudX settings first' }, { status: 400 });
    }
    return NextResponse.json(await probeErrorList(cfg));
  }

  const result = await sweepAccount({ id: account.id, name: account.name }, { force: true });
  return NextResponse.json(result);
}
