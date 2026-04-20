// Overview screen: fleet KPIs, sparklines, activity feed, alerts.

const OverviewScreen = ({ fleetState }) => {
  const { data: devices }  = useResource(fetchDevices);
  const { data: nodes }    = useResource(fetchNodes);
  const { data: sessions } = useResource(fetchSessions);
  const { data: builds }   = useResource(fetchBuilds);

  const counts = {
    running:  sessions.filter(s => s.status === 'running').length,
    pending:  sessions.filter(s => s.status === 'pending').length,
    success:  sessions.filter(s => s.status === 'success').length,
    failed:   sessions.filter(s => s.status === 'failed').length,
  };
  const completed  = counts.success + counts.failed;
  const passRate   = completed > 0 ? +((counts.success / completed) * 100).toFixed(1) : 0;

  const kpis = [
    {
      label: 'Active sessions', value: counts.running, unit: '',
      series: MOCK_KPI_SERIES.active_sessions, color: 'var(--run)',
      delta: '', deltaGood: true, sub: `${sessions.length} total in DB`,
    },
    {
      label: 'Queue depth', value: counts.pending, unit: '',
      series: MOCK_KPI_SERIES.queue_depth, color: 'var(--warn)',
      delta: '', deltaGood: counts.pending === 0,
      sub: counts.pending > 0 ? 'Awaiting capacity' : 'queue clear',
    },
    {
      label: 'Pass rate', value: passRate, unit: '%',
      series: MOCK_KPI_SERIES.pass_rate_24h, color: 'var(--ok)',
      delta: '', deltaGood: passRate >= 90,
      sub: `${counts.success} / ${completed} sessions`,
    },
    {
      label: 'Healing rate', value: 0, unit: '%',
      series: MOCK_KPI_SERIES.healing_rate, color: 'var(--heal)',
      delta: '', deltaGood: true, sub: 'no heals captured yet',
    },
  ];

  const countBy = (pred) => devices.filter(pred).length;
  const devicesByStatus = [
    { label: 'Free',     count: countBy(d => d.status === 'free'),     color: 'var(--ok)' },
    { label: 'Busy',     count: countBy(d => d.status === 'busy'),     color: 'var(--run)' },
    { label: 'Reserved', count: countBy(d => d.status === 'reserved'), color: 'var(--heal)' },
    { label: 'Blocked',  count: countBy(d => d.status === 'blocked'),  color: 'var(--fail)' },
    { label: 'Offline',  count: countBy(d => d.status === 'offline'),  color: 'var(--off)' },
  ];
  const totalDevices = Math.max(1, devicesByStatus.reduce((s, d) => s + d.count, 0));

  const byPlatform = ['android', 'ios'].map(os => {
    const own  = devices.filter(d => d.platform === os);
    const free = own.filter(d => d.status === 'free').length;
    const busy = own.filter(d => d.status === 'busy').length;
    return { os, free, busy, total: own.length };
  });

  const aliveNodes    = nodes.filter(n => n.status === 'healthy').length;
  const degradedNodes = nodes.filter(n => n.status === 'degraded').length;
  const offlineNodes  = nodes.filter(n => n.status === 'offline').length;

  return (
    <div className="scroll" style={{
      flex: 1, overflow: 'auto', padding: 16,
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) 340px',
      gap: 14, alignContent: 'start',
    }}>
      {/* LEFT column */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
        {/* KPI row */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
          {kpis.map(k => <KpiCard key={k.label} {...k}/>)}
        </div>

        {/* Fleet composition */}
        <Panel title="Fleet · Devices" subtitle={`${devices.length} total across ${nodes.length} node${nodes.length === 1 ? '' : 's'}`}
          right={<Tag tone="muted">live</Tag>}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1px 1fr', gap: 16 }}>
            {/* Status breakdown */}
            <div>
              <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 8 }}>
                By status
              </div>
              {/* Stacked bar */}
              <div style={{
                display: 'flex', height: 8, borderRadius: 2, overflow: 'hidden',
                marginBottom: 10, background: 'var(--bg-3)',
              }}>
                {devicesByStatus.map(d => (
                  <div key={d.label} title={`${d.label}: ${d.count}`}
                       style={{ flex: d.count, background: d.color, opacity: 0.9 }}/>
                ))}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {devicesByStatus.map(d => (
                  <div key={d.label} style={{
                    display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5,
                    padding: '3px 0',
                  }}>
                    <StatusDot color={d.color} size={6}/>
                    <span style={{ color: 'var(--fg-1)' }}>{d.label}</span>
                    <span style={{ flex: 1, color: 'var(--fg-3)', borderBottom: '1px dotted var(--line-2)', margin: '0 4px', transform: 'translateY(-4px)' }}/>
                    <span className="tabnum" style={{ color: 'var(--fg-0)' }}>{d.count}</span>
                    <span className="tabnum" style={{ color: 'var(--fg-3)', width: 34, textAlign: 'right' }}>
                      {Math.round(d.count / totalDevices * 100)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div style={{ background: 'var(--line-1)' }}/>

            {/* Platform breakdown */}
            <div>
              <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 8 }}>
                By platform
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {byPlatform.map(p => (
                  <div key={p.os}>
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 4 }}>
                      <Platform os={p.os} showLabel size={11}/>
                      <span style={{ marginLeft: 'auto', fontSize: 11.5 }} className="tabnum">
                        <span style={{ color: 'var(--ok)' }}>{p.free}</span>
                        <span style={{ color: 'var(--fg-3)' }}> / </span>
                        <span style={{ color: 'var(--run)' }}>{p.busy}</span>
                        <span style={{ color: 'var(--fg-3)' }}> / </span>
                        <span style={{ color: 'var(--fg-1)' }}>{p.total}</span>
                      </span>
                    </div>
                    <div style={{ display: 'flex', height: 6, borderRadius: 2, overflow: 'hidden', background: 'var(--bg-3)' }}>
                      <div style={{ flex: p.free, background: 'var(--ok)' }}/>
                      <div style={{ flex: p.busy, background: 'var(--run)' }}/>
                      <div style={{ flex: p.total - p.free - p.busy, background: 'var(--off)', opacity: 0.4 }}/>
                    </div>
                  </div>
                ))}
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 14 }}>
                <span style={{ color: 'var(--ok)' }}>■</span> free{' · '}
                <span style={{ color: 'var(--run)' }}>■</span> busy{' · '}
                <span style={{ color: 'var(--fg-3)' }}>■</span> other
              </div>
            </div>
          </div>
        </Panel>

        {/* Session duration histogram + Node map */}
        <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 14 }}>
          <Panel title="Session duration · last 1h" subtitle="p50 2m 14s · p95 8m 32s"
            right={<SegSmall options={['1h','24h','7d']} value="1h"/>}>
            <DurationHistogram/>
          </Panel>
          <Panel title="Nodes" subtitle={`${aliveNodes} healthy · ${degradedNodes} degraded · ${offlineNodes} offline`}>
            <NodeHealthGrid nodes={nodes}/>
          </Panel>
        </div>

        {/* Recent builds row */}
        <Panel title="Recent builds" right={<button style={{ fontSize: 11, color: 'var(--fg-2)' }}>View all →</button>} noPad>
          <div>
            {builds.length === 0
              ? <div style={{ padding: 20, fontSize: 11.5, color: 'var(--fg-3)', textAlign: 'center' }}>
                  No builds yet
                </div>
              : builds.slice(0, 5).map((b, i) => (
                  <BuildRow key={b.id} build={b} last={i === Math.min(4, builds.length - 1)}/>
                ))}
          </div>
        </Panel>
      </div>

      {/* RIGHT column: alerts + activity */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
        <Panel title="Health alerts" subtitle={`${MOCK_ALERTS.filter(a=>a.level!=='info').length} active`}
          right={<Btn variant="ghost" size="sm">All</Btn>} noPad>
          <div>
            {MOCK_ALERTS.map((a, i) => <AlertRow key={a.id} alert={a} last={i === MOCK_ALERTS.length - 1}/>)}
          </div>
        </Panel>

        <Panel title="Activity" subtitle="Live event stream"
          right={<LiveDot label="LIVE"/>} noPad
          style={{ flex: 1 }}>
          <div className="scroll" style={{ maxHeight: 520, overflowY: 'auto' }}>
            {MOCK_ACTIVITY.map((a, i) => <ActivityRow key={i} a={a}/>)}
          </div>
        </Panel>
      </div>
    </div>
  );
};

// ====== KPI CARD ======
const KpiCard = ({ label, value, unit, series, color, delta, deltaGood, sub }) => (
  <div style={{
    background: 'var(--bg-1)', border: '1px solid var(--line-1)',
    borderRadius: 6, padding: 12, display: 'flex', flexDirection: 'column', gap: 6,
    minHeight: 114,
  }}>
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <span style={{ fontSize: 10.5, color: 'var(--fg-2)', textTransform: 'uppercase', letterSpacing: '.08em' }}>
        {label}
      </span>
      <span style={{
        marginLeft: 'auto', fontSize: 10.5,
        color: deltaGood ? 'var(--ok)' : 'var(--fail)',
      }} className="tabnum">
        {deltaGood ? '▲' : '▼'} {delta}
      </span>
    </div>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 3 }}>
      <span className="tabnum" style={{ fontSize: 26, fontWeight: 500, color: 'var(--fg-0)', letterSpacing: '-0.02em' }}>
        {value}
      </span>
      <span style={{ fontSize: 13, color: 'var(--fg-2)' }}>{unit}</span>
    </div>
    <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between' }}>
      <span style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>{sub}</span>
      <Sparkline data={series} color={color} w={88} h={24} showDot/>
    </div>
  </div>
);

// ====== DURATION HISTOGRAM ======
const DurationHistogram = () => {
  const bins = [
    { l: '<30s', v: 142, status: 'ok' },
    { l: '30s-1m', v: 284, status: 'ok' },
    { l: '1-2m', v: 518, status: 'ok' },
    { l: '2-3m', v: 412, status: 'ok' },
    { l: '3-5m', v: 248, status: 'ok' },
    { l: '5-8m', v: 118, status: 'warn' },
    { l: '8-12m', v: 42, status: 'warn' },
    { l: '>12m', v: 14, status: 'fail' },
  ];
  const max = Math.max(...bins.map(b => b.v));
  const colors = { ok: 'var(--run)', warn: 'var(--warn)', fail: 'var(--fail)' };
  return (
    <div style={{ height: 138, display: 'flex', alignItems: 'flex-end', gap: 4, paddingTop: 6 }}>
      {bins.map(b => {
        const h = (b.v / max) * 100;
        return (
          <div key={b.l} style={{
            flex: 1, display: 'flex', flexDirection: 'column',
            alignItems: 'center', gap: 4,
          }}>
            <span className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)' }}>{b.v}</span>
            <div style={{
              width: '100%', height: `${h}%`,
              background: `linear-gradient(180deg, ${colors[b.status]}, ${colors[b.status]}aa)`,
              borderRadius: '2px 2px 0 0',
              minHeight: 3,
              boxShadow: `inset 0 0 0 1px ${colors[b.status]}66`,
            }}/>
            <span style={{ fontSize: 10, color: 'var(--fg-2)' }}>{b.l}</span>
          </div>
        );
      })}
    </div>
  );
};

// ====== NODE GRID ======
const NodeHealthGrid = ({ nodes = [] }) => (
  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
    {nodes.length === 0 && (
      <div style={{
        gridColumn: '1 / -1', padding: 18, fontSize: 11,
        color: 'var(--fg-3)', textAlign: 'center',
      }}>No nodes connected</div>
    )}
    {nodes.map(n => {
      const color = n.status === 'healthy' ? 'var(--ok)'
                   : n.status === 'degraded' ? 'var(--warn)' : 'var(--fail)';
      return (
        <div key={n.id} title={n.host} style={{
          padding: 6, background: 'var(--bg-2-solid)',
          border: `1px solid ${color}33`, borderLeft: `2px solid ${color}`,
          borderRadius: 3,
        }}>
          <div style={{ fontSize: 10, color: 'var(--fg-1)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {n.host.split('.')[0]}
          </div>
          <div className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)' }}>
            {n.status === 'offline' ? '—' : (
              n.devices_busy != null
                ? `${n.devices_busy}/${n.device_count}`
                : `${n.device_count}`
            )}
          </div>
        </div>
      );
    })}
  </div>
);

// ====== BUILD ROW ======
const BuildRow = ({ build, last }) => {
  const rate = build.pass_rate;
  const rateColor = rate >= 95 ? 'var(--ok)' : rate >= 85 ? 'var(--warn)' : 'var(--fail)';
  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: '120px 1fr 90px 140px 90px auto',
      alignItems: 'center', gap: 12,
      padding: '10px 14px',
      borderBottom: last ? 'none' : '1px solid var(--line-1)',
      fontSize: 12,
    }}>
      <StatusBadge status={build.status === 'running' ? 'running' : build.status === 'passed' ? 'passed' : 'failed'} size="sm"/>
      <div style={{ minWidth: 0 }}>
        <div style={{ color: 'var(--fg-0)', fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {build.name}
        </div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>
          {build.commit} · @{build.author} · {relTime(build.started_at)}
        </div>
      </div>
      <div className="tabnum" style={{ fontSize: 11.5 }}>
        <span style={{ color: 'var(--ok)' }}>{build.passed}</span>
        <span style={{ color: 'var(--fg-3)' }}>/</span>
        <span style={{ color: 'var(--fg-1)' }}>{build.total}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <div style={{
          flex: 1, height: 4, background: 'var(--bg-3)', borderRadius: 2, overflow: 'hidden', display: 'flex',
        }}>
          <div style={{ width: `${rate}%`, background: rateColor }}/>
          <div style={{ width: `${100-rate}%`, background: 'var(--fail)', opacity: 0.4 }}/>
        </div>
        <span className="tabnum" style={{ fontSize: 11, color: rateColor, width: 40, textAlign: 'right' }}>{rate}%</span>
      </div>
      <span className="tabnum" style={{ fontSize: 11, color: 'var(--fg-2)' }}>
        {formatDur(build.duration_ms)}
      </span>
      <button style={{ color: 'var(--fg-3)' }}><IconChevRight size={13}/></button>
    </div>
  );
};

// ====== ALERT ROW ======
const AlertRow = ({ alert, last }) => {
  const colors = {
    error: 'var(--fail)', warn: 'var(--warn)', info: 'var(--run)'
  };
  const c = colors[alert.level];
  return (
    <div style={{
      padding: 10,
      borderBottom: last ? 'none' : '1px solid var(--line-1)',
      display: 'flex', gap: 10,
    }}>
      <div style={{
        width: 2, background: c, borderRadius: 2, flex: 'none',
      }}/>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
          <span style={{ fontSize: 11.5, color: 'var(--fg-0)', fontWeight: 500 }}>{alert.title}</span>
          <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--fg-3)' }} className="tabnum">{relTime(Date.now() - alert.age * 1000)}</span>
        </div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-2)', marginTop: 2 }}>{alert.sub}</div>
      </div>
    </div>
  );
};

// ====== ACTIVITY ROW ======
const ActivityRow = ({ a }) => {
  const iconMap = {
    fail: [IconAlert, 'var(--fail)'],
    pass: [IconCheck, 'var(--ok)'],
    heal: [IconHeal, 'var(--heal)'],
    start: [IconPlay, 'var(--run)'],
    node: [IconNodes, 'var(--warn)'],
    device: [IconDevices, 'var(--fg-1)'],
    reserve: [IconReserve, 'var(--heal)'],
  };
  const [Ic, color] = iconMap[a.kind] || [IconBolt, 'var(--fg-1)'];
  return (
    <div style={{
      padding: '8px 12px', borderBottom: '1px solid var(--line-1)',
      display: 'flex', gap: 10, animation: 'stream-in 0.2s ease',
    }}>
      <div style={{
        width: 22, height: 22, flex: 'none', borderRadius: 4,
        background: `${color}1a`, color,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <Ic size={12}/>
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 11.5, color: 'var(--fg-0)' }}>{a.msg}</div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 1 }}>{a.sub}</div>
      </div>
      <span className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)', flex: 'none' }}>
        {a.at < 60 ? `${a.at}s` : a.at < 3600 ? `${Math.floor(a.at/60)}m` : `${Math.floor(a.at/3600)}h`}
      </span>
    </div>
  );
};

const SegSmall = ({ options, value, onChange }) => (
  <div style={{ display: 'inline-flex', gap: 1, background: 'var(--bg-2-solid)', border: '1px solid var(--line-1)', borderRadius: 4, padding: 1 }}>
    {options.map(o => (
      <button key={o} onClick={() => onChange?.(o)} style={{
        padding: '2px 8px', fontSize: 10.5,
        color: value === o ? 'var(--fg-0)' : 'var(--fg-3)',
        background: value === o ? 'var(--bg-3)' : 'transparent',
        borderRadius: 3,
      }}>{o}</button>
    ))}
  </div>
);

// ====== utils ======
const relTime = (ts) => {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s/60)}m ago`;
  if (s < 86400) return `${Math.floor(s/3600)}h ago`;
  return `${Math.floor(s/86400)}d ago`;
};
const formatDur = (ms) => {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
};

Object.assign(window, { OverviewScreen, KpiCard, relTime, formatDur, SegSmall });
