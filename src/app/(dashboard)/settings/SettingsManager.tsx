'use client';

import { useCallback, useEffect, useState } from 'react';

const INTERVAL_KEY = 'wms.checkIntervalMinutes';

export default function SettingsManager() {
  const [interval, setIntervalValue] = useState('15');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean }>({ text: '', ok: true });

  const load = useCallback(async () => {
    const res = await fetch('/api/settings');
    if (res.ok) {
      const data = await res.json();
      setIntervalValue(String(data[INTERVAL_KEY] ?? '15'));
    } else {
      setMsg({ text: 'Could not load settings', ok: false });
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const n = Number(interval);
    if (!Number.isFinite(n) || n < 1 || n > 1440) {
      setMsg({ text: 'Interval must be between 1 and 1440 minutes.', ok: false });
      return;
    }
    setSaving(true);
    setMsg({ text: '', ok: true });
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [INTERVAL_KEY]: n }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setIntervalValue(String(data[INTERVAL_KEY]));
        setMsg({ text: 'Settings saved.', ok: true });
      } else {
        setMsg({ text: data.error || 'Could not save settings', ok: false });
      }
    } catch {
      setMsg({ text: 'Network error', ok: false });
    } finally {
      setSaving(false);
    }
  }

  const perDay = Number(interval) > 0 ? Math.floor((24 * 60) / Number(interval)) : 0;

  return (
    <>
      <div className="title-banner">
        <div className="title-text">
          SETTINGS<span className="crt-cursor" style={{ color: 'var(--green)' }}>_</span>
        </div>
      </div>

      <div className="panel">
        <div className="panel-title">&gt; CLOUDX STATUS CHECKING</div>
        {loading ? (
          <div className="notes">Loading…</div>
        ) : (
          <form onSubmit={save}>
            <div className="filters" style={{ marginBottom: 4 }}>
              <div className="filter-group">
                <div className="filter-label">&gt; CHECK EVERY (MINUTES)</div>
                <input
                  className="filter-field"
                  type="number"
                  min={1}
                  max={1440}
                  value={interval}
                  onChange={(e) => setIntervalValue(e.target.value)}
                  style={{ minWidth: 120 }}
                />
              </div>
              <button className="submit-btn" type="submit" disabled={saving}>
                {saving ? '[ SAVING... ]' : '[ SAVE SETTINGS ]'}
              </button>
            </div>
            <div className={`form-msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</div>
            <div className="notes">
              How often each account&rsquo;s CloudX &ldquo;imported with errors&rdquo; endpoint is
              called &mdash; about {perDay.toLocaleString()} calls per account per day.
            </div>
            <div className="notes">
              An individual account can override this on its CloudX panel in Account Management.
            </div>
          </form>
        )}
      </div>

      <div className="panel">
        <div className="panel-title">&gt; HOW THE SCHEDULE WORKS</div>
        <div className="notes" style={{ marginBottom: 6 }}>
          The <code>wms:check</code> job runs on a fixed cron schedule and acts only as a heartbeat.
          Each run asks which accounts are due based on the interval above and the time they were
          last checked, so changing the frequency here takes effect without touching the hosting
          platform.
        </div>
        <div className="notes" style={{ marginBottom: 6 }}>
          Set the cron to run at least as often as the shortest interval you want &mdash; a 5&nbsp;minute
          cron cannot deliver a 1&nbsp;minute check. Running it more often than needed is harmless:
          accounts that are not due are skipped without calling CloudX.
        </div>
        <div className="notes">
          &ldquo;Run check now&rdquo; on an account ignores the interval entirely.
        </div>
      </div>

      <div className="footer-bar">{'═'.repeat(120)}</div>
      <div className="ready">READY<span className="crt-cursor">_</span></div>
    </>
  );
}
