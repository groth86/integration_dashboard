import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import {
  getAllSettings,
  setSetting,
  SETTING_KEYS,
  INTERVAL_MIN,
  INTERVAL_MAX,
} from '@/lib/settings';
import { describeDbError, isSchemaDrift } from '@/lib/dbErrors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  try {
    return NextResponse.json(await getAllSettings());
  } catch (e) {
    console.error('[settings] load failed:', e);
    return NextResponse.json(
      { error: isSchemaDrift(e) ? describeDbError(e) : 'Could not load settings.' },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request) {
  const session = await getSession();
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  const raw = body[SETTING_KEYS.wmsCheckIntervalMinutes];
  if (raw !== undefined) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < INTERVAL_MIN || n > INTERVAL_MAX) {
      return NextResponse.json(
        { error: `Check interval must be between ${INTERVAL_MIN} and ${INTERVAL_MAX} minutes` },
        { status: 400 },
      );
    }
    await setSetting(SETTING_KEYS.wmsCheckIntervalMinutes, String(Math.round(n)));
  }

  return NextResponse.json(await getAllSettings());
}
