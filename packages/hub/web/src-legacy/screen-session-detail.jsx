// Session Detail — the hero screen.
// Layout: left = video + metadata + healing timeline; right = streaming command log + device logs tabs.

const SessionDetailScreen = ({ session, onBack, live }) => {
  const s = session || FEATURED_SESSION;
  const [logFilter, setLogFilter] = useState('all');   // all | ok | error | heal
  const [logQ, setLogQ] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [rightTab, setRightTab] = useState('cmd');     // cmd | device | caps
  const [visibleCount, setVisibleCount] = useState(MOCK_COMMANDS.length);
  const logRef = useRef(null);

  // If "running", stream new commands in incrementally
  const streaming = s.status === 'running';
  useEffect(() => {
    if (!streaming || !live) { setVisibleCount(MOCK_COMMANDS.length); return; }
    setVisibleCount(8);
    const t = setInterval(() => {
      setVisibleCount(c => Math.min(MOCK_COMMANDS.length, c + 1));
    }, 1400);
    return () => clearInterval(t);
  }, [streaming, live, s.id]);

  useEffect(() => {
    if (autoScroll && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [visibleCount, autoScroll]);

  const filteredCmds = MOCK_COMMANDS.slice(0, visibleCount).filter(c => {
    if (logFilter === 'ok' && c.kind !== 'ok') return false;
    if (logFilter === 'error' && c.kind !== 'error') return false;
    if (logFilter === 'heal' && c.kind !== 'heal') return false;
    if (logQ && !(`${c.method} ${c.path} ${c.name} ${c.arg || ''}`.toLowerCase().includes(logQ.toLowerCase()))) return false;
    return true;
  });

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Header */}
      <div style={{
        padding: '10px 16px', borderBottom: '1px solid var(--line-1)',
        display: 'flex', alignItems: 'center', gap: 14, background: 'var(--bg-0)',
      }}>
        <button onClick={onBack} style={{ color: 'var(--fg-2)' }}>
          <IconCollapse size={14}/>
        </button>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <StatusBadge status={s.status}/>
            <span style={{ fontSize: 14, color: 'var(--fg-0)', fontWeight: 500 }}>{s.title}</span>
            {s.failure_category && (
              <Tag tone="default" style={{ color: 'var(--fail)', borderColor: 'var(--fail)44' }}>
                {s.failure_category}
              </Tag>
            )}
          </div>
          <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 2 }}>
            sess_{s.id.slice(5,17)} · build {s.build_name} · started {relTime(s.started_at)} · {formatDur(s.duration_ms)}
          </div>
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <Btn variant="outline" size="sm" icon={<IconCopy size={11}/>}>Copy session ID</Btn>
          <Btn variant="outline" size="sm" icon={<IconDownload size={11}/>}>Logs</Btn>
          <Btn variant="outline" size="sm" icon={<IconExternal size={11}/>}>Node</Btn>
          <Btn variant="danger" size="sm" icon={<IconStop size={11}/>}>Terminate</Btn>
        </div>
      </div>

      <div style={{
        flex: 1, display: 'grid',
        gridTemplateColumns: 'minmax(0, 1.35fr) minmax(380px, 1fr)',
        gap: 0, minHeight: 0,
      }}>
        {/* LEFT: Video + meta + healing + device logs */}
        <div className="scroll" style={{ overflow: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Video */}
          <VideoPanel session={s} live={live}/>

          {/* Metadata grid */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <MetadataPanel session={s}/>
            <CapabilitiesPanel session={s}/>
          </div>

          {/* AI failure analysis */}
          {s.status === 'failed' && <AIAnalysisPanel session={s}/>}

          {/* Healing timeline */}
          {s.healing_count > 0 && <HealingTimeline/>}
        </div>

        {/* RIGHT: tabs — command log / device log / capabilities */}
        <div style={{
          borderLeft: '1px solid var(--line-1)',
          display: 'flex', flexDirection: 'column', minHeight: 0,
          background: 'var(--bg-1)',
        }}>
          {/* Tab strip */}
          <div style={{
            borderBottom: '1px solid var(--line-1)', display: 'flex',
            padding: '0 8px', alignItems: 'stretch',
          }}>
            {[
              ['cmd', 'Command log', MOCK_COMMANDS.length],
              ['device', 'Device log', MOCK_DEVICE_LOGS.length],
            ].map(([k, l, n]) => {
              const active = rightTab === k;
              return (
                <button key={k} onClick={() => setRightTab(k)} style={{
                  padding: '10px 12px', fontSize: 11.5,
                  color: active ? 'var(--fg-0)' : 'var(--fg-2)',
                  borderBottom: `2px solid ${active ? 'var(--acc-500)' : 'transparent'}`,
                  display: 'inline-flex', alignItems: 'center', gap: 6,
                }}>
                  {l}
                  <span className="tabnum" style={{
                    fontSize: 10, padding: '1px 5px', borderRadius: 3,
                    background: active ? 'var(--acc-900)66' : 'var(--bg-3)',
                    color: active ? 'var(--acc-400)' : 'var(--fg-3)',
                  }}>{n}</span>
                </button>
              );
            })}
            <div style={{ flex: 1 }}/>
            {streaming && live && <LiveDot/>}
          </div>

          {rightTab === 'cmd' && (
            <>
              {/* Log filter bar */}
              <div style={{
                padding: '8px 10px', borderBottom: '1px solid var(--line-1)',
                display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap',
              }}>
                <Input placeholder="grep…"
                  icon={<IconTerm size={11} style={{ color: 'var(--fg-3)' }}/>}
                  value={logQ} onChange={e => setLogQ(e.target.value)}
                  style={{ flex: 1, minWidth: 140, height: 24 }}/>
                <LogFilterBtn active={logFilter === 'all'} onClick={() => setLogFilter('all')} count={MOCK_COMMANDS.length}>all</LogFilterBtn>
                <LogFilterBtn active={logFilter === 'ok'} onClick={() => setLogFilter('ok')}
                  color="var(--ok)" count={MOCK_COMMANDS.filter(c=>c.kind==='ok').length}>ok</LogFilterBtn>
                <LogFilterBtn active={logFilter === 'error'} onClick={() => setLogFilter('error')}
                  color="var(--fail)" count={MOCK_COMMANDS.filter(c=>c.kind==='error').length}>err</LogFilterBtn>
                <LogFilterBtn active={logFilter === 'heal'} onClick={() => setLogFilter('heal')}
                  color="var(--heal)" count={MOCK_COMMANDS.filter(c=>c.kind==='heal').length}>heal</LogFilterBtn>
              </div>

              {/* Log list */}
              <div ref={logRef} className="scroll" onWheel={() => setAutoScroll(false)}
                   style={{ flex: 1, overflow: 'auto', position: 'relative' }}>
                {filteredCmds.map(c => <CommandRow key={c.idx} c={c}/>)}
                {streaming && live && visibleCount < MOCK_COMMANDS.length && <StreamingIndicator/>}
              </div>

              {/* Footer */}
              <div style={{
                padding: '6px 10px', borderTop: '1px solid var(--line-1)',
                display: 'flex', alignItems: 'center', gap: 10,
                fontSize: 10.5, color: 'var(--fg-3)',
              }}>
                <Toggle checked={autoScroll} onChange={setAutoScroll} label="auto-scroll"/>
                <span style={{ marginLeft: 'auto' }} className="tabnum">
                  {filteredCmds.length} shown · {visibleCount} loaded · {MOCK_COMMANDS.length} total
                </span>
              </div>
            </>
          )}

          {rightTab === 'device' && (
            <div className="scroll" style={{ flex: 1, overflow: 'auto' }}>
              {MOCK_DEVICE_LOGS.map((l, i) => <DeviceLogRow key={i} l={l}/>)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// ====== VIDEO PANEL ======
const VideoPanel = ({ session, live }) => {
  const isRunning = session.status === 'running' && live;
  const [playing, setPlaying] = useState(isRunning);
  const [t, setT] = useState(isRunning ? session.duration_ms : Math.floor(session.duration_ms * 0.83));

  useEffect(() => {
    if (!playing) return;
    const h = setInterval(() => setT(tt => Math.min(session.duration_ms, tt + 1000)), 1000);
    return () => clearInterval(h);
  }, [playing, session.duration_ms]);

  return (
    <div style={{
      background: 'var(--bg-1)', border: '1px solid var(--line-1)',
      borderRadius: 6, overflow: 'hidden',
    }}>
      <div style={{
        padding: '8px 12px', borderBottom: '1px solid var(--line-1)',
        display: 'flex', alignItems: 'center', gap: 8,
      }}>
        <IconVideo size={12} style={{ color: 'var(--fg-2)' }}/>
        <span style={{ fontSize: 11, color: 'var(--fg-1)', textTransform: 'uppercase', letterSpacing: '.08em' }}>MJPEG stream</span>
        <span className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)' }}>
          {session.device_name} · {session.node_host}
        </span>
        {isRunning && <LiveDot/>}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          <Btn variant="ghost" size="sm" icon={<IconDownload size={11}/>}/>
          <Btn variant="ghost" size="sm" icon={<IconExternal size={11}/>}/>
        </div>
      </div>

      {/* Video frame (fake phone screen) */}
      <div style={{
        aspectRatio: '16 / 10',
        background: 'radial-gradient(ellipse at center, #0a0f12 0%, #05080a 100%)',
        position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <MockPhoneFrame os={session.device_platform} failed={session.status === 'failed'}/>
        {/* scanline overlay */}
        <div style={{
          position: 'absolute', inset: 0, pointerEvents: 'none',
          background: 'repeating-linear-gradient(0deg, transparent 0 3px, #00000022 3px 4px)',
        }}/>
        {isRunning && (
          <div style={{
            position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none',
          }}>
            <div style={{
              position: 'absolute', top: 0, bottom: 0, width: '30%',
              background: 'linear-gradient(90deg, transparent, #34d39922, transparent)',
              animation: 'scan 3s linear infinite',
            }}/>
          </div>
        )}
        {/* corner HUD */}
        <div style={{
          position: 'absolute', top: 10, left: 12, fontSize: 10, color: 'var(--fg-2)',
          fontFamily: 'var(--font-mono)', display: 'flex', gap: 10,
        }}>
          <span><span style={{ color: 'var(--fg-3)' }}>FPS</span> 30</span>
          <span><span style={{ color: 'var(--fg-3)' }}>RES</span> 1290×2796</span>
          <span><span style={{ color: 'var(--fg-3)' }}>LAT</span> 42ms</span>
        </div>
        <div style={{
          position: 'absolute', top: 10, right: 12, fontSize: 10,
          fontFamily: 'var(--font-mono)', color: 'var(--fg-1)',
        }}>
          <span className="tabnum">{formatTime(t)} / {formatTime(session.duration_ms)}</span>
        </div>
      </div>

      {/* Controls */}
      <div style={{
        padding: '8px 12px', borderTop: '1px solid var(--line-1)',
        display: 'flex', alignItems: 'center', gap: 10,
      }}>
        <button onClick={() => setPlaying(!playing)} style={{
          width: 26, height: 26, borderRadius: 4,
          background: 'var(--acc-600)', color: '#001812',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          {playing ? <IconPause size={12}/> : <IconPlay size={12}/>}
        </button>
        <div style={{ flex: 1, height: 6, background: 'var(--bg-3)', borderRadius: 3, overflow: 'hidden', position: 'relative' }}>
          <div style={{ width: `${(t/session.duration_ms)*100}%`, height: '100%', background: 'var(--acc-500)' }}/>
          {/* Markers for healing events & failure */}
          <EventMarker pct={78} color="var(--heal)" label="heal"/>
          {session.status === 'failed' && <EventMarker pct={90} color="var(--fail)" label="fail"/>}
        </div>
        <span className="tabnum" style={{ fontSize: 10.5, color: 'var(--fg-3)', minWidth: 80, textAlign: 'right' }}>
          {formatTime(t)}
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          {['0.5x','1x','2x'].map(s => (
            <button key={s} style={{
              padding: '2px 6px', fontSize: 10,
              color: s === '1x' ? 'var(--fg-0)' : 'var(--fg-3)',
              background: s === '1x' ? 'var(--bg-3)' : 'transparent',
              borderRadius: 3,
            }}>{s}</button>
          ))}
        </div>
      </div>
    </div>
  );
};

const EventMarker = ({ pct, color, label }) => (
  <div style={{
    position: 'absolute', top: -2, bottom: -2, left: `${pct}%`, width: 2,
    background: color, boxShadow: `0 0 4px ${color}`,
  }} title={label}/>
);

// Fake phone rendering of a checkout screen w/ highlighted failing button
const MockPhoneFrame = ({ os, failed }) => {
  const rounded = os === 'ios' ? 32 : 20;
  return (
    <div style={{
      width: 182, aspectRatio: '9/19.5',
      borderRadius: rounded, background: '#0c1012',
      border: '2px solid #1a2126', boxShadow: '0 20px 40px -20px #000, inset 0 0 0 1px #263136',
      display: 'flex', flexDirection: 'column', overflow: 'hidden',
      position: 'relative',
    }}>
      {/* Status bar */}
      <div style={{
        height: 18, padding: '0 12px', display: 'flex', alignItems: 'center',
        fontSize: 9, color: 'var(--fg-0)', justifyContent: 'space-between',
      }}>
        <span>12:14</span>
        <span style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
          <span style={{ width: 8, height: 5, border: '1px solid currentColor', borderRadius: 1 }}/>
        </span>
      </div>

      {/* App content — checkout */}
      <div style={{ padding: '10px 12px', flex: 1, display: 'flex', flexDirection: 'column', gap: 8, fontSize: 8 }}>
        <div style={{ fontSize: 10, fontWeight: 600, color: '#e7ecea' }}>Checkout</div>
        <div style={{ fontSize: 7, color: '#808785' }}>Shipping · Payment · Review</div>

        <div style={{
          padding: 6, border: '1px solid #1f2a2f', borderRadius: 4,
          background: '#0f1518', display: 'flex', flexDirection: 'column', gap: 3,
        }}>
          <div style={{ color: '#aeb7b4' }}>1 Infinite Loop</div>
          <div style={{ color: '#5a6361' }}>Cupertino, CA 95014</div>
        </div>

        <div style={{
          padding: '4px 6px', background: '#151b1e', borderRadius: 3,
          color: '#98a19e', display: 'flex', justifyContent: 'space-between',
        }}>
          <span>Total</span><span>£49.99</span>
        </div>

        <div style={{ flex: 1 }}/>

        {/* The failing button — Apple Pay */}
        <div style={{
          padding: '6px 8px', background: failed ? '#000' : '#1a1f22',
          borderRadius: 4, textAlign: 'center',
          color: failed ? '#e7ecea' : '#98a19e',
          position: 'relative',
          border: failed ? `1px dashed var(--fail)` : '1px solid #252e32',
          animation: failed ? 'blink 1.8s steps(2, end) infinite' : 'none',
        }}>
           Pay with Apple Pay
          {failed && (
            <>
              <div style={{
                position: 'absolute', inset: -4, border: '2px solid var(--fail)', borderRadius: 6,
                pointerEvents: 'none', boxShadow: '0 0 12px var(--fail)',
              }}/>
              <div style={{
                position: 'absolute', top: -14, left: -2, fontSize: 7, color: 'var(--fail)',
                background: 'var(--fail-bg)', padding: '1px 4px', borderRadius: 2,
                border: '1px solid var(--fail)55',
              }}>element not found</div>
            </>
          )}
        </div>
        <div style={{ padding: 4, textAlign: 'center', fontSize: 7, color: '#4a5452' }}>Cancel</div>
      </div>
      {/* Home indicator */}
      {os === 'ios' && (
        <div style={{
          position: 'absolute', bottom: 4, left: '50%', transform: 'translateX(-50%)',
          width: 60, height: 2, background: '#4a5452', borderRadius: 999,
        }}/>
      )}
    </div>
  );
};

// ====== META PANELS ======
const MetadataPanel = ({ session }) => (
  <div style={{
    background: 'var(--bg-1)', border: '1px solid var(--line-1)',
    borderRadius: 6, padding: 12,
  }}>
    <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 8 }}>
      Metadata
    </div>
    <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', rowGap: 4, columnGap: 12, fontSize: 11.5 }}>
      <Meta k="Device">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <Platform os={session.device_platform} size={11}/>
          {session.device_name} · {session.device_version}
        </div>
      </Meta>
      <Meta k="Node" v={session.node_host}/>
      <Meta k="Build" v={session.build_name}/>
      <Meta k="Author" v={`@${session.author}`}/>
      <Meta k="Commands" v={`${session.commands_count} (${session.commands_failed} failed)`}/>
      <Meta k="Healing">
        {session.healing_count > 0 ? (
          <span style={{ color: 'var(--heal)' }}>{session.healing_count} attempts · tier 5 resolved</span>
        ) : <span style={{ color: 'var(--fg-3)' }}>none</span>}
      </Meta>
    </div>
  </div>
);

const Meta = ({ k, v, children }) => (
  <>
    <span style={{ color: 'var(--fg-3)' }}>{k}</span>
    <span style={{ color: 'var(--fg-0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      {children || v}
    </span>
  </>
);

const CapabilitiesPanel = ({ session }) => (
  <div style={{
    background: 'var(--bg-1)', border: '1px solid var(--line-1)',
    borderRadius: 6, padding: 12, fontSize: 10.5, overflow: 'hidden',
  }}>
    <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 8, display: 'flex' }}>
      <span style={{ flex: 1 }}>Capabilities</span>
      <span style={{ color: 'var(--fg-3)' }}>JSON</span>
    </div>
    <pre style={{
      margin: 0, fontFamily: 'var(--font-mono)', fontSize: 10.5,
      color: 'var(--fg-1)', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
    }}>
{`{
  `}<span style={{ color: 'var(--acc-400)' }}>"platformName"</span>{`: `}<span style={{ color: 'var(--heal)' }}>"{session.capabilities.platformName}"</span>{`,
  `}<span style={{ color: 'var(--acc-400)' }}>"deviceName"</span>{`: `}<span style={{ color: 'var(--heal)' }}>"{session.capabilities.deviceName}"</span>{`,
  `}<span style={{ color: 'var(--acc-400)' }}>"platformVersion"</span>{`: `}<span style={{ color: 'var(--heal)' }}>"{session.capabilities.platformVersion}"</span>{`,
  `}<span style={{ color: 'var(--acc-400)' }}>"automationName"</span>{`: `}<span style={{ color: 'var(--heal)' }}>"{session.capabilities.automationName}"</span>{`,
  `}<span style={{ color: 'var(--acc-400)' }}>"app"</span>{`: `}<span style={{ color: 'var(--heal)' }}>"{session.capabilities.app}"</span>{`,
  `}<span style={{ color: 'var(--acc-400)' }}>"newCommandTimeout"</span>{`: `}<span style={{ color: 'var(--warn)' }}>120</span>{`
}`}</pre>
  </div>
);

// ====== AI ANALYSIS ======
const AIAnalysisPanel = ({ session }) => (
  <div style={{
    background: 'linear-gradient(135deg, var(--bg-1), var(--acc-900)22 70%, var(--bg-1))',
    border: '1px solid var(--acc-600)44', borderRadius: 6, padding: 14,
    position: 'relative', overflow: 'hidden',
  }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
      <div style={{
        width: 22, height: 22, borderRadius: 4, background: 'var(--acc-600)',
        color: '#001812', display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}><IconBolt size={12}/></div>
      <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--fg-0)', textTransform: 'uppercase', letterSpacing: '.08em' }}>
        AI failure analysis
      </span>
      <Tag tone="accent">claude · sonnet 4.5</Tag>
      <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--fg-3)' }} className="tabnum">
        generated 2.1s · 1,847 tok
      </span>
    </div>
    <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-1)', lineHeight: 1.6 }}>
      {session.ai_analysis}
    </p>
    <div style={{ display: 'flex', gap: 6, marginTop: 12 }}>
      <Btn variant="secondary" size="sm" icon={<IconCopy size={11}/>}>Copy</Btn>
      <Btn variant="secondary" size="sm" icon={<IconExternal size={11}/>}>Open related</Btn>
      <Btn variant="outline" size="sm">Not helpful</Btn>
    </div>
  </div>
);

// ====== HEALING TIMELINE ======
const HealingTimeline = () => {
  const tiers = HEALING_TIERS;
  const events = MOCK_HEALING;
  const total = events.reduce((s, e) => s + e.duration_ms, 0);

  return (
    <div style={{
      background: 'var(--bg-1)', border: '1px solid var(--line-1)',
      borderRadius: 6, padding: 14,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
        <IconHeal size={13} style={{ color: 'var(--heal)', marginRight: 6 }}/>
        <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--fg-0)', textTransform: 'uppercase', letterSpacing: '.08em' }}>
          Self-healing timeline
        </span>
        <Tag tone="muted" style={{ marginLeft: 10 }}>
          5 tiers · resolved tier 5 · {formatDur(total)}
        </Tag>
        <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--fg-3)' }}>
          original: <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--fg-1)' }}>
            //XCUIElementTypeButton[@name="Pay with Apple Pay"]
          </span>
        </span>
      </div>

      {/* Tier track */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 14 }}>
        {tiers.map(t => {
          const ev = events.find(e => e.tier === t.tier);
          const resolved = ev?.status === 'success';
          return (
            <div key={t.tier} style={{
              flex: ev ? ev.duration_ms : 1,
              minWidth: 60,
              padding: '6px 8px', borderRadius: 4,
              background: resolved ? `${t.color}22` : ev ? `${t.color}11` : 'var(--bg-3)',
              border: `1px solid ${resolved ? t.color : ev ? `${t.color}44` : 'var(--line-1)'}`,
              position: 'relative', opacity: ev ? 1 : 0.45,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 2 }}>
                <span style={{
                  width: 14, height: 14, borderRadius: 3, fontSize: 9, fontWeight: 600,
                  background: t.color, color: '#001812',
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                }}>{t.tier}</span>
                <span style={{ fontSize: 10.5, color: 'var(--fg-0)', fontWeight: 500 }}>{t.name}</span>
                {ev && (resolved
                  ? <IconCheck size={10} style={{ color: 'var(--ok)', marginLeft: 'auto' }}/>
                  : <IconX size={10} style={{ color: 'var(--fail)', marginLeft: 'auto' }}/>
                )}
              </div>
              <div style={{ fontSize: 9.5, color: 'var(--fg-3)' }}>
                {ev ? `${(ev.duration_ms/1000).toFixed(1)}s` : t.desc}
              </div>
            </div>
          );
        })}
      </div>

      {/* Detail list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
        {events.map((e, i) => {
          const t = tiers.find(tt => tt.tier === e.tier);
          return (
            <div key={i} style={{
              display: 'flex', gap: 10, padding: '6px 0',
              borderTop: i === 0 ? 'none' : '1px solid var(--line-1)',
              alignItems: 'flex-start',
            }}>
              <span style={{
                flex: 'none', width: 16, height: 16, borderRadius: 3, fontSize: 9,
                background: t.color, color: '#001812', fontWeight: 600,
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                marginTop: 2,
              }}>{e.tier}</span>
              <div style={{ flex: 1, fontSize: 11 }}>
                <div>
                  <span style={{ color: 'var(--fg-0)', fontWeight: 500 }}>{t.name}</span>
                  <span style={{ color: 'var(--fg-3)', marginLeft: 8 }}>
                    +{formatTime(e.at_ms)} · {(e.duration_ms/1000).toFixed(1)}s
                  </span>
                </div>
                <div style={{ color: 'var(--fg-2)', fontSize: 10.5, marginTop: 1 }}>{e.summary}</div>
                {e.resolved_selector && (
                  <div style={{
                    marginTop: 4, padding: '3px 6px', background: 'var(--bg-2-solid)',
                    border: '1px solid var(--line-2)', borderRadius: 3,
                    fontSize: 10.5, color: 'var(--acc-400)', fontFamily: 'var(--font-mono)',
                    overflow: 'auto',
                  }}>{e.resolved_selector}</div>
                )}
              </div>
              <StatusBadge status={e.status === 'success' ? 'success' : 'failed'} size="sm"/>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ====== COMMAND ROW ======
const CommandRow = ({ c }) => {
  const kindColors = {
    ok: { bg: 'transparent', fg: 'var(--fg-1)', badge: 'var(--ok)' },
    error: { bg: 'var(--fail-bg)88', fg: 'var(--fg-0)', badge: 'var(--fail)' },
    heal: { bg: 'var(--heal-bg)44', fg: 'var(--fg-0)', badge: 'var(--heal)' },
  };
  const col = kindColors[c.kind];
  const statusColor = c.status === 200 ? 'var(--ok)' : c.status >= 500 ? 'var(--fail)' : 'var(--warn)';

  return (
    <div style={{
      padding: '5px 10px',
      borderBottom: '1px solid var(--line-1)',
      background: col.bg,
      fontSize: 11, fontFamily: 'var(--font-mono)', lineHeight: 1.45,
      animation: 'stream-in 0.18s ease',
    }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
        <span style={{ color: 'var(--fg-3)', fontSize: 10 }} className="tabnum">{c.ts}</span>
        {c.kind === 'heal' ? (
          <span style={{
            padding: '0px 5px', fontSize: 9.5, fontWeight: 600,
            background: `var(--tier-${c.tier})`, color: '#001812', borderRadius: 2,
          }}>T{c.tier}</span>
        ) : (
          <span style={{
            color: c.method === 'POST' ? 'var(--ok)' : c.method === 'GET' ? 'var(--run)' : c.method === 'DELETE' ? 'var(--fail)' : 'var(--fg-2)',
            fontSize: 10, fontWeight: 600, minWidth: 40,
          }}>{c.method}</span>
        )}
        <span style={{ color: col.fg, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {c.kind === 'heal' ? c.name : (c.path || c.name)}
        </span>
        <span style={{ color: statusColor, fontSize: 10 }} className="tabnum">{c.status}</span>
        <span style={{ color: 'var(--fg-3)', fontSize: 10 }} className="tabnum">
          {c.duration_ms < 1000 ? `${c.duration_ms}ms` : `${(c.duration_ms/1000).toFixed(1)}s`}
        </span>
      </div>
      {(c.arg || c.note) && (
        <div style={{ marginLeft: c.kind === 'heal' ? 0 : 58, color: 'var(--fg-3)', fontSize: 10.5, marginTop: 1 }}>
          {c.arg && <span style={{ color: 'var(--acc-400)' }}>{c.arg}</span>}
          {c.note && <span style={{ color: c.kind === 'error' ? 'var(--fail)' : 'var(--fg-2)' }}> · {c.note}</span>}
        </div>
      )}
    </div>
  );
};

const LogFilterBtn = ({ active, color, count, children, onClick }) => (
  <button onClick={onClick} style={{
    padding: '2px 6px', fontSize: 10.5, height: 24,
    borderRadius: 3,
    background: active ? 'var(--bg-3)' : 'transparent',
    color: active ? (color || 'var(--fg-0)') : 'var(--fg-2)',
    border: `1px solid ${active ? 'var(--line-2)' : 'transparent'}`,
    display: 'inline-flex', alignItems: 'center', gap: 4,
  }}>
    {children}
    <span style={{ fontSize: 9.5, color: 'var(--fg-3)' }} className="tabnum">{count}</span>
  </button>
);

const StreamingIndicator = () => (
  <div style={{
    padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 8,
    color: 'var(--acc-400)', fontSize: 11,
  }}>
    <div style={{ width: 10, height: 10, border: '2px solid var(--acc-500)', borderTopColor: 'transparent', borderRadius: 999, animation: 'spin 0.8s linear infinite' }}/>
    streaming command…
  </div>
);

const DeviceLogRow = ({ l }) => {
  const levelColor = l.lvl === 'E' ? 'var(--fail)' : l.lvl === 'W' ? 'var(--warn)' : l.lvl === 'D' ? 'var(--fg-3)' : 'var(--run)';
  return (
    <div style={{
      padding: '4px 10px', borderBottom: '1px solid var(--line-1)',
      fontSize: 10.5, fontFamily: 'var(--font-mono)',
      display: 'flex', gap: 8, alignItems: 'baseline',
    }}>
      <span className="tabnum" style={{ color: 'var(--fg-3)', fontSize: 10 }}>{l.ts}</span>
      <span style={{ color: levelColor, fontWeight: 600, width: 10 }}>{l.lvl}</span>
      <span style={{ color: 'var(--acc-400)', minWidth: 96 }}>{l.tag}</span>
      <span style={{ color: 'var(--fg-1)', flex: 1 }}>{l.msg}</span>
    </div>
  );
};

const formatTime = (ms) => {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2,'0')}:${String(rem).padStart(2,'0')}`;
};

Object.assign(window, { SessionDetailScreen, HealingTimeline, formatTime });
