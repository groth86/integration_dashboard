'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import Pagination, { clampPage } from '@/components/Pagination';

type AccountRow = {
  id: number;
  name: string;
  isActive: boolean;
  createdAt: string;
  recordCount: number;
  userCount: number;
  lastRecordAt: string | null;
};

function stamp(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString('en-GB') : '—';
}

export default function AccountsManager() {
  const [rows, setRows] = useState<AccountRow[]>([]);
  const [loading, setLoading] = useState(true);

  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean }>({ text: '', ok: true });

  const [busyId, setBusyId] = useState<number | null>(null);
  const [renameId, setRenameId] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // --- CloudX (WMS) settings, one account at a time ---
  type WmsCfg = {
    enabled: boolean;
    tokenUrl: string;
    clientId: string;
    hasClientSecret: boolean;
    scope: string;
    errorListUrl: string;
    listPath: string;
    referenceField: string;
    checkIntervalMinutes: number | null;
    globalIntervalMinutes: number;
    checkTypes: string;
    lastCheckedAt: string | null;
    lastError: string | null;
    encryptionReady: boolean;
  };
  const [wmsId, setWmsId] = useState<number | null>(null);
  const [wms, setWms] = useState<WmsCfg | null>(null);
  const [wmsSecret, setWmsSecret] = useState('');
  const [wmsSaving, setWmsSaving] = useState(false);
  const [wmsMsg, setWmsMsg] = useState<{ text: string; ok: boolean }>({ text: '', ok: true });
  const [wmsSample, setWmsSample] = useState('');
  const [wmsLoadError, setWmsLoadError] = useState('');

  /**
   * Call the endpoint and show what comes back, suggesting how to read it.
   * The response shape isn't documented, so this is how the mapping gets set
   * up — from here, rather than from API docs that do not exist.
   */
  async function probeWms(a: AccountRow) {
    if (!wms) return;
    setWmsSaving(true);
    setWmsSample('');
    setWmsMsg({ text: 'Calling CloudX…', ok: true });
    try {
      // Save first so the probe uses what is on screen.
      await fetch(`/api/accounts/${a.id}/wms`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...wms, clientSecret: wmsSecret || undefined }),
      });
      const res = await fetch(`/api/accounts/${a.id}/wms?probe=1`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.ok === false) {
        setWmsMsg({ text: d.error || 'Probe failed', ok: false });
        return;
      }
      setWmsSample(d.sample || '');
      const next = { ...wms };
      let applied: string[] = [];
      if (!wms.listPath && d.suggestedListPath !== null && d.suggestedListPath !== undefined) {
        next.listPath = d.suggestedListPath;
        applied.push(`array path "${d.suggestedListPath || '(top level)'}"`);
      }
      if (!wms.referenceField && d.suggestedReferenceField) {
        next.referenceField = d.suggestedReferenceField;
        applied.push(`reference field "${d.suggestedReferenceField}"`);
      }
      setWms(next);
      setWmsSecret('');
      const fields = d.candidateFields?.length ? ` Fields available: ${d.candidateFields.join(', ')}.` : '';
      setWmsMsg({
        text:
          `Returned ${d.itemCount ?? 0} item(s).` +
          (applied.length ? ` Suggested ${applied.join(' and ')} — review and save.` : '') +
          fields,
        ok: true,
      });
    } catch {
      setWmsMsg({ text: 'Network error', ok: false });
    } finally {
      setWmsSaving(false);
    }
  }

  async function openWms(a: AccountRow) {
    if (wmsId === a.id) {
      setWmsId(null);
      setWms(null);
      return;
    }
    setWmsId(a.id);
    setWms(null);
    setWmsSecret('');
    setWmsMsg({ text: '', ok: true });
    setWmsLoadError('');
    const res = await fetch(`/api/accounts/${a.id}/wms`);
    if (res.ok) {
      setWms(await res.json());
    } else {
      // Surface this rather than leaving the panel on "Loading…" forever.
      const d = await res.json().catch(() => ({}));
      setWmsLoadError(d.error || `Could not load CloudX settings (HTTP ${res.status}).`);
    }
  }

  async function saveWms(a: AccountRow) {
    if (!wms) return;
    setWmsSaving(true);
    setWmsMsg({ text: '', ok: true });
    try {
      const res = await fetch(`/api/accounts/${a.id}/wms`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...wms, clientSecret: wmsSecret || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setWmsSecret('');
        setWms({ ...wms, hasClientSecret: data.hasClientSecret });
        setWmsMsg({ text: 'CloudX settings saved.', ok: true });
      } else {
        setWmsMsg({ text: data.error || 'Could not save settings', ok: false });
      }
    } catch {
      setWmsMsg({ text: 'Network error', ok: false });
    } finally {
      setWmsSaving(false);
    }
  }

  async function runWmsCheck(a: AccountRow) {
    if (!wms) return;
    setWmsSaving(true);
    setWmsMsg({ text: 'Saving…', ok: true });
    try {
      // Save first so the check uses what is on screen. The button is enabled
      // by the on-screen checkbox, so without this a ticked-but-unsaved
      // "enabled" reaches the server as disabled.
      const saved = await fetch(`/api/accounts/${a.id}/wms`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...wms, clientSecret: wmsSecret || undefined }),
      });
      if (!saved.ok) {
        const s = await saved.json().catch(() => ({}));
        setWmsMsg({ text: s.error || 'Could not save settings', ok: false });
        return;
      }
      const s = await saved.json().catch(() => ({}));
      setWmsSecret('');
      setWms({ ...wms, hasClientSecret: s.hasClientSecret ?? wms.hasClientSecret });

      setWmsMsg({ text: 'Checking…', ok: true });
      const res = await fetch(`/api/accounts/${a.id}/wms`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setWmsMsg({ text: d.error || 'Check failed', ok: false });
      } else if (d.message) {
        setWmsMsg({ text: d.message, ok: false });
      } else {
        // Field names match SweepResult in src/lib/wmsSweep.ts.
        setWmsMsg({
          text:
            `CloudX listed ${d.listed}: ${d.flagged} newly Imported with Errors, ` +
            `${d.pending} newly Pending Import, ${d.cleared} cleared, ` +
            `${d.unmatched} not found in the dashboard.`,
          ok: true,
        });
        await load();
      }
    } catch {
      setWmsMsg({ text: 'Network error', ok: false });
    } finally {
      setWmsSaving(false);
    }
  }

  const [showInactive, setShowInactive] = useState(true);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const load = useCallback(async () => {
    const res = await fetch('/api/accounts?manage=1');
    if (res.ok) setRows(await res.json());
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    const name = newName.trim();
    if (!name) {
      setMsg({ text: 'Enter an account name.', ok: false });
      return;
    }
    setCreating(true);
    setMsg({ text: '', ok: true });
    try {
      const res = await fetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setMsg({ text: `Created "${data.name}".`, ok: true });
        setNewName('');
        await load();
      } else {
        setMsg({ text: data.error || 'Could not create account', ok: false });
      }
    } catch {
      setMsg({ text: 'Network error', ok: false });
    } finally {
      setCreating(false);
    }
  }

  async function patch(id: number, body: Record<string, unknown>, okText: string) {
    setBusyId(id);
    setMsg({ text: '', ok: true });
    try {
      const res = await fetch(`/api/accounts/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setMsg({ text: okText, ok: true });
        await load();
      } else {
        setMsg({ text: data.error || 'Update failed', ok: false });
      }
    } catch {
      setMsg({ text: 'Network error', ok: false });
    } finally {
      setBusyId(null);
    }
  }

  function toggleActive(a: AccountRow) {
    const next = !a.isActive;
    if (!next && a.recordCount > 0) {
      const ok = confirm(
        `Deactivate "${a.name}"?\n\n` +
          `${a.recordCount.toLocaleString()} record(s) will be hidden from the Overview, ` +
          `Integration Log, filters and exports.\n\nNothing is deleted — reactivating restores everything.`,
      );
      if (!ok) return;
    }
    patch(a.id, { isActive: next }, `"${a.name}" is now ${next ? 'active' : 'inactive'}.`);
  }

  function startRename(a: AccountRow) {
    setRenameId(renameId === a.id ? null : a.id);
    setRenameValue(a.name);
    setMsg({ text: '', ok: true });
  }

  async function saveRename(a: AccountRow) {
    const name = renameValue.trim();
    if (!name) {
      setMsg({ text: 'Account name cannot be empty.', ok: false });
      return;
    }
    if (name === a.name) {
      setRenameId(null);
      return;
    }
    await patch(a.id, { name }, `Renamed to "${name}".`);
    setRenameId(null);
  }

  const visible = showInactive ? rows : rows.filter((r) => r.isActive);
  const current = clampPage(page, visible.length, pageSize);
  const paged = pageSize > 0 ? visible.slice((current - 1) * pageSize, current * pageSize) : visible;
  const activeCount = rows.filter((r) => r.isActive).length;

  return (
    <>
      <div className="title-banner">
        <div className="title-text">
          ACCOUNT MANAGEMENT<span className="crt-cursor" style={{ color: 'var(--green)' }}>_</span>
        </div>
      </div>

      <div className="tiles" style={{ maxWidth: 560, marginBottom: 18 }}>
        <div className="tile">
          <div className="tile-label">&gt; TOTAL</div>
          <div className="tile-value">{rows.length}</div>
          <div className="tile-sub">accounts</div>
        </div>
        <div className="tile">
          <div className="tile-label">&gt; ACTIVE</div>
          <div className="tile-value ok">{activeCount}</div>
          <div className="tile-sub">visible across the app</div>
        </div>
        <div className="tile">
          <div className="tile-label">&gt; INACTIVE</div>
          <div className="tile-value bad">{rows.length - activeCount}</div>
          <div className="tile-sub">hidden everywhere else</div>
        </div>
      </div>

      {/* Create */}
      <div className="panel">
        <div className="panel-title">&gt; ADD ACCOUNT</div>
        <form onSubmit={createAccount}>
          <div className="filters" style={{ marginBottom: 4 }}>
            <div className="filter-group">
              <div className="filter-label">&gt; ACCOUNT NAME</div>
              <input
                className="filter-field"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Aarke USA (Amazon)"
                style={{ minWidth: 260 }}
              />
            </div>
            <button className="submit-btn" type="submit" disabled={creating}>
              {creating ? '[ ADDING... ]' : '[ ADD ACCOUNT ]'}
            </button>
          </div>
          <div className={`form-msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</div>
          <div className="notes">
            The name must match exactly what the integration sends, or its records will create a
            second account instead of attaching to this one.
          </div>
        </form>
      </div>

      {/* List */}
      <div className="panel">
        <div
          className="panel-title"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
        >
          <span>&gt; ACCOUNTS</span>
          <label className="checkline" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={showInactive}
              onChange={(e) => {
                setShowInactive(e.target.checked);
                setPage(1);
              }}
            />
            Show inactive
          </label>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <td>ACCOUNT</td>
                <td>STATUS</td>
                <td style={{ textAlign: 'right' }}>RECORDS</td>
                <td style={{ textAlign: 'right' }}>USERS</td>
                <td>LAST RECORD</td>
                <td></td>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td className="cell-empty" colSpan={6}>Loading…</td>
                </tr>
              )}
              {!loading && visible.length === 0 && (
                <tr>
                  <td className="cell-empty" colSpan={6}>
                    No accounts yet. Add one above, or let an integration create it on first delivery.
                  </td>
                </tr>
              )}
              {paged.map((a) => (
                <Fragment key={a.id}>
                  <tr style={{ opacity: a.isActive ? 1 : 0.6 }}>
                    <td className="row-cell">{a.name}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {a.isActive ? (
                        <span className="status-success" style={{ padding: '2px 8px' }}>ACTIVE</span>
                      ) : (
                        <span className="status-failed" style={{ padding: '2px 8px' }}>INACTIVE</span>
                      )}
                    </td>
                    <td className="row-cell" style={{ textAlign: 'right' }}>
                      {a.recordCount.toLocaleString()}
                    </td>
                    <td className="row-cell" style={{ textAlign: 'right' }}>{a.userCount}</td>
                    <td className="row-cell" style={{ whiteSpace: 'nowrap' }}>{stamp(a.lastRecordAt)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button
                        className="submit-btn"
                        style={{ padding: '3px 12px', fontSize: 11, marginRight: 6 }}
                        onClick={() => startRename(a)}
                        disabled={busyId === a.id}
                      >
                        {renameId === a.id ? 'CANCEL' : 'RENAME'}
                      </button>
                      <button
                        className="submit-btn"
                        style={{ padding: '3px 12px', fontSize: 11, marginRight: 6 }}
                        onClick={() => openWms(a)}
                        title="CloudX API settings for this account"
                      >
                        {wmsId === a.id ? 'CLOSE' : 'CLOUDX'}
                      </button>
                      <button
                        className={a.isActive ? 'icon-btn' : 'submit-btn'}
                        style={a.isActive ? undefined : { padding: '3px 12px', fontSize: 11 }}
                        onClick={() => toggleActive(a)}
                        disabled={busyId === a.id}
                      >
                        {busyId === a.id ? '...' : a.isActive ? 'DEACTIVATE' : 'ACTIVATE'}
                      </button>
                    </td>
                  </tr>

                  {wmsId === a.id && (
                    <tr>
                      <td colSpan={6} style={{ padding: '12px' }}>
                        {wmsLoadError ? (
                          <div className="form-msg err">{wmsLoadError}</div>
                        ) : !wms ? (
                          <div className="notes">Loading CloudX settings…</div>
                        ) : (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              saveWms(a);
                            }}
                          >
                            <div className="filter-label" style={{ marginBottom: 8 }}>
                              &gt; CLOUDX API — {a.name.toUpperCase()}
                            </div>

                            {!wms.encryptionReady && (
                              <div className="form-msg err" style={{ marginBottom: 8 }}>
                                CREDENTIALS_KEY is not set on the server — secrets cannot be stored
                                until it is. Generate one with: openssl rand -base64 32
                              </div>
                            )}

                            <label className="checkline" style={{ marginBottom: 10 }}>
                              <input
                                type="checkbox"
                                checked={wms.enabled}
                                onChange={(e) => setWms({ ...wms, enabled: e.target.checked })}
                              />
                              Check this account&rsquo;s records against CloudX
                            </label>

                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))', gap: 12 }}>
                              <div className="filter-group">
                                <div className="filter-label">&gt; TOKEN URL (OAUTH)</div>
                                <input className="filter-field" value={wms.tokenUrl}
                                  onChange={(e) => setWms({ ...wms, tokenUrl: e.target.value })}
                                  placeholder="https://.../oauth/token" />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">&gt; CLIENT ID</div>
                                <input className="filter-field" value={wms.clientId}
                                  onChange={(e) => setWms({ ...wms, clientId: e.target.value })} />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">
                                  &gt; CLIENT SECRET {wms.hasClientSecret ? '(stored — leave blank to keep)' : '(not set)'}
                                </div>
                                <input className="filter-field" type="password" autoComplete="new-password"
                                  value={wmsSecret} onChange={(e) => setWmsSecret(e.target.value)}
                                  placeholder={wms.hasClientSecret ? '••••••••' : ''} />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">&gt; SCOPE (OPTIONAL)</div>
                                <input className="filter-field" value={wms.scope}
                                  onChange={(e) => setWms({ ...wms, scope: e.target.value })} />
                              </div>
                              <div className="filter-group" style={{ gridColumn: '1 / -1' }}>
                                <div className="filter-label">&gt; IMPORTED-WITH-ERRORS ENDPOINT</div>
                                <input className="filter-field" value={wms.errorListUrl}
                                  onChange={(e) => setWms({ ...wms, errorListUrl: e.target.value })}
                                  placeholder="https://.../api/pick-tickets/imported-with-errors" />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">&gt; ARRAY PATH (BLANK IF TOP LEVEL)</div>
                                <input className="filter-field" value={wms.listPath}
                                  onChange={(e) => setWms({ ...wms, listPath: e.target.value })}
                                  placeholder="data" />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">&gt; ORDER REFERENCE FIELD</div>
                                <input className="filter-field" value={wms.referenceField}
                                  onChange={(e) => setWms({ ...wms, referenceField: e.target.value })}
                                  placeholder="orderReference" />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">&gt; INTEGRATION TYPES (COMMA SEPARATED)</div>
                                <input className="filter-field" value={wms.checkTypes}
                                  onChange={(e) => setWms({ ...wms, checkTypes: e.target.value })}
                                  placeholder="Pick Ticket" />
                              </div>
                              <div className="filter-group">
                                <div className="filter-label">
                                  &gt; CHECK EVERY (MIN) — BLANK USES GLOBAL ({wms.globalIntervalMinutes})
                                </div>
                                <input className="filter-field" type="number" min={1} max={1440}
                                  value={wms.checkIntervalMinutes ?? ''}
                                  onChange={(e) => setWms({ ...wms,
                                    checkIntervalMinutes: e.target.value === '' ? null : Number(e.target.value) })}
                                  placeholder={String(wms.globalIntervalMinutes)} />
                              </div>
                            </div>

                            {wmsSample && (
                              <div style={{ marginTop: 12 }}>
                                <div className="filter-label">&gt; SAMPLE RESPONSE</div>
                                <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                                  maxHeight: 260, overflow: 'auto', fontSize: 11, margin: '4px 0 8px' }}>
                                  {wmsSample}
                                </pre>
                              </div>
                            )}

                            <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                              <button className="submit-btn" type="submit" disabled={wmsSaving}>
                                {wmsSaving ? '[ WORKING... ]' : '[ SAVE SETTINGS ]'}
                              </button>
                              <button className="submit-btn" type="button" disabled={wmsSaving}
                                onClick={() => probeWms(a)}
                                title="Call the endpoint and show the raw response">
                                [ FETCH SAMPLE ]
                              </button>
                              <button className="submit-btn" type="button" disabled={wmsSaving || !wms.enabled}
                                onClick={() => runWmsCheck(a)}
                                title={wms.enabled ? 'Check this account now' : 'Enable and save first'}>
                                [ RUN CHECK NOW ]
                              </button>
                            </div>

                            <div className={`form-msg ${wmsMsg.ok ? 'ok' : 'err'}`}>{wmsMsg.text}</div>
                            {wms.lastCheckedAt && (
                              <div className="notes">Last checked {stamp(wms.lastCheckedAt)}.</div>
                            )}
                            {wms.lastError && (
                              <div className="notes" style={{ color: 'var(--red)' }}>
                                Last error: {wms.lastError}
                              </div>
                            )}
                            <div className="notes">
                              Records returned by this endpoint are marked &ldquo;Imported with Errors&rdquo;,
                              and tickets CloudX has left in &ldquo;Pending Import&rdquo; for over an hour are
                              marked &ldquo;Pending Import&rdquo;.
                              Anything already flagged that the endpoint no longer returns goes back to
                              Success — so fixing an order in the WMS clears it here on the next check.
                            </div>
                            <div className="notes">
                              The secret is encrypted before storage and never sent back to this page.
                            </div>
                          </form>
                        )}
                      </td>
                    </tr>
                  )}

                  {renameId === a.id && (
                    <tr>
                      <td colSpan={6} style={{ padding: '10px 12px' }}>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            saveRename(a);
                          }}
                          style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}
                        >
                          <div className="filter-group">
                            <div className="filter-label">&gt; NEW NAME</div>
                            <input
                              className="filter-field"
                              value={renameValue}
                              onChange={(e) => setRenameValue(e.target.value)}
                              style={{ minWidth: 260 }}
                            />
                          </div>
                          <button className="submit-btn" type="submit" disabled={busyId === a.id}>
                            [ SAVE NAME ]
                          </button>
                          <span className="notes" style={{ maxWidth: 420 }}>
                            Renaming does not move existing records — they stay attached by id. But
                            incoming data is matched by name, so update the integration to match.
                          </span>
                        </form>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>

        <Pagination
          page={current}
          pageSize={pageSize}
          total={visible.length}
          onPage={setPage}
          onPageSize={(s) => {
            setPageSize(s);
            setPage(1);
          }}
          label="accounts"
        />

        <div className="notes" style={{ marginTop: 10 }}>
          * Inactive accounts are hidden from the Overview, Integration Log, every dropdown and all
          exports. Nothing is deleted and user assignments are preserved.
        </div>
        <div className="notes">
          * An account that is still receiving data will reactivate itself on the next delivery. To
          keep one hidden, stop its workflow from sending first.
        </div>
      </div>

      <div className="footer-bar">{'═'.repeat(120)}</div>
      <div className="ready">READY<span className="crt-cursor">_</span></div>
    </>
  );
}
