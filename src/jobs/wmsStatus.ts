// npm run wms:check — ask CloudX which pick tickets are currently sitting in
// "Imported with Errors" and reconcile the dashboard against that list.
//
// Run this frequently from cron (every few minutes). How often each account is
// actually polled is a dashboard setting, not a cron setting: this job skips
// accounts that are not yet due. That keeps the frequency adjustable from the
// Settings page without touching Railway.
import 'dotenv/config';
import { sweepAll } from '../lib/wmsSweep';

const DRY_RUN = ['1', 'true', 'yes'].includes((process.env.WMS_DRY_RUN || '').toLowerCase());
const FORCE = ['1', 'true', 'yes'].includes((process.env.WMS_FORCE || '').toLowerCase());
const FLAG_LOOKBACK_HOURS = Number(process.env.WMS_FLAG_LOOKBACK_HOURS || String(24 * 30));

async function main() {
  console.log(`[wms] dryRun=${DRY_RUN} force=${FORCE} flagLookbackHours=${FLAG_LOOKBACK_HOURS}`);

  const results = await sweepAll({
    flagLookbackHours: FLAG_LOOKBACK_HOURS,
    dryRun: DRY_RUN,
    force: FORCE,
  });

  if (!results.length) {
    console.log('[wms] no active accounts have CloudX checking enabled.');
    process.exit(0);
  }

  let failures = 0;
  for (const r of results) {
    if (r.skipped) {
      console.log(`[wms] ${r.accountName}: skipped — ${r.message}`);
      continue;
    }
    if (r.message) {
      // A message on a non-skipped result means the call did not succeed.
      failures++;
      console.log(`[wms] ${r.accountName}: ${r.message}`);
      continue;
    }
    console.log(
      `[wms] ${r.accountName}: listed=${r.listed} flagged=${r.flagged} pending=${r.pending} ` +
        `cleared=${r.cleared} unmatched=${r.unmatched}`,
    );
  }

  console.log('[wms] done.');
  // Non-zero on failure so a broken integration shows as a failed scheduled run
  // rather than quietly doing nothing for days.
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('[wms] failed:', e);
  process.exit(1);
});
