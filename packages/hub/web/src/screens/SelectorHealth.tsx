/**
 * Selector Health (docs/adr/0031): the locators self-healing had to rescue, so a team can fix
 * them in the test before they break for good. One tab per decision: to fix, verifying (marked
 * fixed, waiting for three clean builds), fixed and muted.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Btn,
  Dialog,
  EmptyState,
  FieldError,
  IconCopy,
  Menu,
  Panel,
  Skeleton,
  Status,
} from '../primitives';
import { locatorCode } from '../inspector/source';
import type { CodeLanguage } from '../inspector/source';
import { copyWithToast } from '../toast';
import type { StateTone } from '../primitives';
import { Page, errText, fieldStyle, fmtDate, sectionStyle } from './Account';
import { actOnSelector, fetchHealingSummary, fetchSelectorDetail, fetchSelectors } from '../api';
import type {
  HealingSummary,
  SelectorAction,
  SelectorDetail,
  SelectorItem,
  SelectorList,
  SelectorStateView,
  SelectorTab,
} from '../api';

const TABS: [SelectorTab, string][] = [
  ['fix', 'To fix'],
  ['verifying', 'Verifying'],
  ['fixed', 'Fixed'],
  ['muted', 'Muted'],
];
const WINDOWS = [7, 30, 90];

const STATE: Record<SelectorStateView['status'], [StateTone, string]> = {
  active: ['warn', 'To fix'],
  pending: ['busy', 'Verifying'],
  resolved: ['ok', 'Fixed'],
  muted: ['off', 'Muted'],
};

const ACTIONS: Record<SelectorStateView['status'], [SelectorAction, string][]> = {
  active: [
    ['mark_fixed', 'Mark fixed'],
    ['mute', 'Mute'],
  ],
  pending: [
    ['cancel_verification', 'Cancel verification'],
    ['mute', 'Mute'],
  ],
  resolved: [
    ['mark_fixed', 'Mark fixed again'],
    ['mute', 'Mute'],
  ],
  muted: [['unmute', 'Unmute']],
};

const fmtSpent = (ms: number) =>
  ms < 1000
    ? `${ms} ms`
    : ms < 60_000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${Math.round(ms / 60_000)} min`;

function StateWord({ state }: { state: SelectorStateView | null }) {
  const [tone, word] = STATE[state?.status ?? 'active'];
  return (
    <Status tone={tone} size="sm">
      {word}
      {state?.status === 'pending' ? ` · ${state.cleanBuilds} of 3 builds` : ''}
    </Status>
  );
}

function Stat({ label, value, prior }: { label: string; value: string; prior?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 140 }}>
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>{label}</span>
      <span className="tabnum" style={{ fontSize: 20, lineHeight: '28px', fontWeight: 600 }}>
        {value}
      </span>
      {prior !== undefined && (
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>
          {prior} the window before
        </span>
      )}
    </div>
  );
}

export const SelectorHealthScreen = () => {
  const [tab, setTab] = useState<SelectorTab>('fix');
  const [days, setDays] = useState(30);
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<SelectorList | null>(null);
  const [summary, setSummary] = useState<HealingSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<SelectorItem | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [l, s] = await Promise.all([
        fetchSelectors({ tab, days, q: q.trim(), page }),
        fetchHealingSummary(days),
      ]);
      setList(l);
      setSummary(s);
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, [tab, days, q, page]);

  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;

  return (
    <Page
      title="Selector health"
      subtitle="Locators that self-healing had to rescue on /wd/hub. Fix them in the test: a healed find is a test about to break."
    >
      <Panel
        title="Heals"
        subtitle={`Last ${days} days`}
        style={sectionStyle}
        right={
          <select
            aria-label="Window"
            value={days}
            onChange={(e) => {
              setDays(Number(e.target.value));
              setPage(1);
            }}
            style={fieldStyle}
          >
            {WINDOWS.map((d) => (
              <option key={d} value={d}>
                Last {d} days
              </option>
            ))}
          </select>
        }
      >
        {summary ? (
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
            <Stat
              label="Heals"
              value={String(summary.current.totalHeals)}
              prior={String(summary.prior.totalHeals)}
            />
            <Stat label="Selectors" value={String(summary.current.distinctSelectors)} />
            <Stat label="Sessions" value={String(summary.current.sessionsTouched)} />
            <Stat label="Time spent healing" value={fmtSpent(summary.current.timeSpentMs)} />
            <Stat label="Verifying" value={String(summary.pendingCount)} />
          </div>
        ) : (
          <Skeleton height={48} />
        )}
      </Panel>

      <Panel title="Selectors" style={{ ...sectionStyle, minWidth: 0 }} noPad>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '0 20px',
            borderBottom: '1px solid var(--line)',
            flexWrap: 'wrap',
          }}
        >
          <div
            role="tablist"
            aria-label="Selector state"
            style={{ display: 'flex', gap: 4, flex: 1 }}
          >
            {TABS.map(([key, label]) => {
              const active = tab === key;
              return (
                <button
                  key={key}
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(key);
                    setPage(1);
                  }}
                  style={{
                    padding: '10px 8px',
                    fontSize: 14,
                    lineHeight: '20px',
                    fontWeight: 500,
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    borderBottom: `2px solid ${active ? 'var(--text-primary)' : 'transparent'}`,
                    marginBottom: -1,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {label}
                  <span className="tabnum" style={{ marginLeft: 6, color: 'var(--text-muted)' }}>
                    {list?.counts[key] ?? '–'}
                  </span>
                </button>
              );
            })}
          </div>
          <input
            aria-label="Search selectors"
            placeholder="Search selectors"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
            className="mono"
            style={{ ...fieldStyle, width: 260, margin: '8px 0' }}
          />
        </div>
        {error && (
          <div style={{ padding: '12px 20px' }}>
            <FieldError>Failed to load: {error}</FieldError>
          </div>
        )}
        {loading && !list && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {list && list.items.length === 0 && !error && (
          <EmptyState
            title={q ? 'No selectors match' : tab === 'fix' ? 'Nothing to fix' : 'None here'}
            note={
              tab === 'fix'
                ? 'When a find on /wd/hub heals, its locator appears here.'
                : 'Selectors move here when someone marks them fixed or mutes them.'
            }
          />
        )}
        {list && list.items.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Selector</th>
                  <th scope="col">App</th>
                  <th scope="col" style={{ textAlign: 'right' }}>
                    Heals
                  </th>
                  <th scope="col" style={{ textAlign: 'right' }}>
                    Sessions
                  </th>
                  <th scope="col">Last healed</th>
                  <th scope="col">Healed to</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((item) => (
                  <tr
                    key={`${item.appId} ${item.strategy} ${item.selector}`}
                    onClick={() => setOpen(item)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td style={{ minWidth: 240, maxWidth: 360 }}>
                      <span style={{ color: 'var(--text-muted)' }}>{item.strategy || '—'} </span>
                      <span className="mono" style={{ wordBreak: 'break-all' }}>
                        {item.selector}
                      </span>
                    </td>
                    <td className="mono">{item.appId || '—'}</td>
                    <td className="tabnum" style={{ textAlign: 'right' }}>
                      {item.heals}
                    </td>
                    <td className="tabnum" style={{ textAlign: 'right' }}>
                      {item.sessions}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(item.lastHealedAt)}</td>
                    <td
                      className="mono"
                      style={{ minWidth: 200, maxWidth: 320, wordBreak: 'break-all' }}
                    >
                      {item.suggestion?.selector ?? '—'}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <StateWord state={item.state} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list && pages > 1 && (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', padding: 16 }}>
            <Btn variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              Previous
            </Btn>
            <span className="tabnum" style={{ alignSelf: 'center', color: 'var(--text-muted)' }}>
              Page {page} of {pages}
            </span>
            <Btn variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>
              Next
            </Btn>
          </div>
        )}
      </Panel>
      {open && (
        <SelectorDialog
          item={open}
          days={days}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
        />
      )}
    </Page>
  );
};

/** The client languages a healed-to locator can be copied in. */
const COPY_AS: [CodeLanguage, string][] = [
  ['java', 'Java'],
  ['python', 'Python'],
  ['javascript', 'WebdriverIO'],
];

function SelectorDialog({
  item,
  days,
  onClose,
  onChanged,
}: {
  item: SelectorItem;
  days: number;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<SelectorDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');

  const load = useCallback(() => {
    fetchSelectorDetail(item, days)
      .then(setDetail)
      .catch((err) => setError(errText(err)));
  }, [item, days]);
  useEffect(load, [load]);

  const act = async (action: SelectorAction) => {
    setBusy(true);
    setError(null);
    try {
      await actOnSelector(item, action, reason.trim() || undefined);
      setReason('');
      load();
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const state = detail?.state ?? item.state;
  const actions = ACTIONS[state?.status ?? 'active'];

  return (
    <Dialog title="Selector" onClose={onClose} busy={busy} width={640}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, fontSize: 14 }}>
        <div>
          <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
            {item.strategy || 'no strategy'} · {item.appId || 'app not known'}
          </div>
          <div className="mono" style={{ wordBreak: 'break-all' }}>
            {item.selector}
          </div>
        </div>
        <StateWord state={state} />
        {!detail && !error && <Skeleton height={60} />}
        {detail && (
          <>
            <div style={{ color: 'var(--text-secondary)' }}>
              Healed {detail.heals === 1 ? 'once' : `${detail.heals} times`} in {detail.sessions}{' '}
              {detail.sessions === 1 ? 'session' : 'sessions'} over {days} days; last{' '}
              {fmtDate(detail.lastHealedAt)}.
            </div>
            {detail.suggestions.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>Healed to</div>
                {detail.suggestions.map((s) => (
                  <div key={s.selector} style={{ display: 'flex', gap: 12, padding: '4px 0' }}>
                    <span className="tabnum" style={{ color: 'var(--text-muted)', width: 48 }}>
                      {Math.round(s.share * 100)}%
                    </span>
                    <span className="mono" style={{ wordBreak: 'break-all', flex: 1 }}>
                      {s.selector}
                    </span>
                    <Menu
                      label={`Copy ${s.selector} as code`}
                      icon={<IconCopy size={16} />}
                      items={COPY_AS.map(([lang, name]) => ({
                        label: `Copy as ${name}`,
                        onSelect: () =>
                          void copyWithToast(
                            locatorCode({ ...s, label: s.selector }, lang),
                            `the ${name} locator`,
                          ),
                      }))}
                    />
                  </div>
                ))}
              </div>
            )}
            {detail.activity.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>Activity</div>
                {detail.activity.slice(0, 8).map((a) => (
                  <div
                    key={a.at + a.action}
                    style={{ color: 'var(--text-secondary)', padding: '2px 0' }}
                  >
                    {fmtDate(a.at)} · {a.action.replace(/_/g, ' ')}
                    {a.reason ? ` · ${a.reason}` : ''}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {error && <FieldError>{error}</FieldError>}
        {detail?.canAct && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              aria-label="Reason"
              placeholder="Reason (optional)"
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
              style={{ ...fieldStyle, flex: 1, minWidth: 200 }}
            />
            {actions.map(([action, label], i) => (
              <Btn
                key={action}
                variant={i === 0 ? 'primary' : 'secondary'}
                disabled={busy}
                onClick={() => void act(action)}
              >
                {label}
              </Btn>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
