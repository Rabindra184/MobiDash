import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  Btn,
  FieldError,
  IconChevRight,
  IconSearch,
  IconX,
  Input,
  LoadError,
  Platform as PlatformBadge,
  Segmented,
  Skeleton,
  STATE_COLOR,
  StatusDot,
  controlStyle,
  useEscapeToClose,
} from '../primitives';
import { useMe } from '../LoginGate';
import { cancelBooking, fetchBookings } from '../api';
import type { ApiError } from '../api';
import { DashboardEvents, useRealtime } from '../realtime';
import type { DashboardDevice } from '../types';
import {
  addDays,
  bookerName,
  bookingErrorText,
  layoutRange,
  localZone,
  mayCancel,
  shortWhen,
  slotFromSelection,
  startOfDay,
  stateLabel,
  stateTone,
  type Bar,
  type Booking,
} from '../bookingModel';

const HOUR = 3_600_000;
const QUARTER = 15 * 60_000;
/** Bookings made by others are not a live event (creation is not one): look again this often. */
const POLL_MS = 30_000;
/** The device column: narrower on a phone, so some hours show beside it. */
function useLabelWidth(): number {
  const query = '(min-width: 768px)';
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide ? 168 : 116;
}
const HOUR_W = 56;
const DAY_W = 128;
const ROW_H = 40;

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const hourOnly = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit' });
const dayName = (ms: number) =>
  new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

type Span = 'day' | 'week';

interface Row {
  id: string;
  name: string;
  platform: 'ios' | 'android';
  udid: string;
}

export interface BookingCalendarProps {
  /** The devices the viewer can see (the Devices list). */
  devices: DashboardDevice[];
  /** The viewer selected an empty stretch: open the booking dialog with it. */
  onBook?: (deviceId: string, slot: { startsAt: number; endsAt: number }) => void;
  /** Changes after a booking is made here, so the calendar reads again at once. */
  refreshKey?: number;
}

/**
 * Bookings of the visible devices over one day or one week (XEN-132): a row per device, a bar
 * per booking with the booker and its state in words. The grid scrolls inside its own box.
 */
export function BookingCalendar({ devices, onBook, refreshKey = 0 }: BookingCalendarProps) {
  const tz = localZone();
  const { me, can } = useMe();
  const canBook = can('reservations:own') && !!onBook;
  const [span, setSpan] = useState<Span>('day');
  const [day, setDay] = useState(() => startOfDay(Date.now(), tz));
  const [platform, setPlatform] = useState<'all' | 'android' | 'ios'>('all');
  const [q, setQ] = useState('');
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const LABEL_W = useLabelWidth();
  const box = useRef<HTMLDivElement>(null);

  // A week runs Monday to Sunday around the day shown.
  const from = span === 'day' ? day : addDays(day, -((new Date(day).getDay() + 6) % 7), tz);
  const to = addDays(from, span === 'day' ? 1 : 7, tz);

  const load = useCallback(async () => {
    try {
      setBookings(await fetchBookings(from, to));
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoaded(true);
      setNow(Date.now());
    }
  }, [from, to]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load, refreshKey]);

  const { subscribe } = useRealtime();
  useEffect(() => {
    let timer: number | undefined;
    const off = subscribe((env) => {
      if (env.event !== DashboardEvents.BOOKING_CHANGED) return;
      // A sweep changes several at once: read them once.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), 300);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [subscribe, load]);

  const ticks = useMemo(() => {
    const out: number[] = [];
    if (span === 'day') for (let t = from; t < to; t += HOUR) out.push(t);
    else for (let i = 0; i < 7; i++) out.push(addDays(from, i, tz));
    return out;
  }, [span, from, to, tz]);
  const pct = (t: number) => ((t - from) / (to - from)) * 100;

  const barsByDevice = useMemo(() => {
    const m = new Map<string, Bar[]>();
    for (const r of layoutRange(bookings, from, to)) m.set(r.deviceId, r.bars);
    return m;
  }, [bookings, from, to]);

  const rows: Row[] = useMemo(() => {
    const out: Row[] = devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      udid: d.udid,
    }));
    // A booking can name a device the list has not caught up with yet.
    const known = new Set(out.map((r) => r.id));
    for (const b of bookings) {
      if (known.has(b.deviceId)) continue;
      known.add(b.deviceId);
      out.push({
        id: b.deviceId,
        name: b.deviceName ?? b.udid,
        platform: b.platform?.toLowerCase() === 'ios' ? 'ios' : 'android',
        udid: b.udid,
      });
    }
    const needle = q.trim().toLowerCase();
    return out
      .filter((r) => platform === 'all' || r.platform === platform)
      .filter((r) => !needle || `${r.name} ${r.udid}`.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [devices, bookings, platform, q]);

  const open = bookings.find((b) => b.id === openId) ?? null;
  const step = (n: number) => {
    setOpenId(null);
    setDay((d) => addDays(d, span === 'day' ? n : 7 * n, tz));
  };

  /** What an empty stretch books: never before now, so "today, this hour" starts soon. */
  const book = (deviceId: string, slot: { startsAt: number; endsAt: number }) => {
    const soonest = Math.ceil(Date.now() / QUARTER) * QUARTER;
    if (slot.endsAt <= soonest) return;
    onBook?.(deviceId, { startsAt: Math.max(slot.startsAt, soonest), endsAt: slot.endsAt });
  };

  const width = span === 'day' ? ticks.length * HOUR_W : 7 * DAY_W;

  // Open at the hour before now (a day) or today (a week), else 08:00 or the first day: not at
  // midnight with the useful hours off to the right.
  const shown = loaded && rows.length > 0;
  useEffect(() => {
    const el = box.current;
    if (!el || !shown) return;
    const t = Date.now();
    const today = t >= from && t < to;
    const at =
      span === 'week' ? (today ? startOfDay(t, tz) : from) : today ? t - HOUR : from + 8 * HOUR;
    const left = Math.max(0, ((at - from) / (to - from)) * width);
    // After the browser has laid out the new width, or it clamps to the old one.
    const raf = window.requestAnimationFrame(() => (el.scrollLeft = left));
    return () => window.cancelAnimationFrame(raf);
  }, [shown, span, from, to, width, tz]);
  const title =
    span === 'day' ? dayName(from) : `${dayName(from)} – ${dayName(addDays(from, 6, tz))}`;

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <div className="flex items-center gap-1">
          <Btn
            variant="ghost"
            size="sm"
            onClick={() => step(-1)}
            title={span === 'day' ? 'Previous day' : 'Previous week'}
            icon={<IconChevRight size={14} style={{ transform: 'rotate(180deg)' }} />}
          />
          <Btn
            variant="ghost"
            size="sm"
            onClick={() => step(1)}
            title={span === 'day' ? 'Next day' : 'Next week'}
            icon={<IconChevRight size={14} />}
          />
          <Btn
            variant="outline"
            size="sm"
            onClick={() => {
              setOpenId(null);
              setDay(startOfDay(Date.now(), tz));
            }}
          >
            Today
          </Btn>
        </div>
        <h2 className="tabnum m-0 min-w-0 flex-1 basis-32 text-sm font-semibold text-ink">
          {title}
        </h2>
        <Segmented
          label="Span"
          value={span}
          options={[
            ['day', 'Day'],
            ['week', 'Week'],
          ]}
          onChange={(s) => {
            setOpenId(null);
            setSpan(s);
          }}
        />
        <select
          aria-label="Platform"
          value={platform}
          onChange={(e) => setPlatform(e.target.value as typeof platform)}
          style={{ ...controlStyle, width: 'auto', height: 32 }}
        >
          <option value="all">All platforms</option>
          <option value="android">Android</option>
          <option value="ios">iOS</option>
        </select>
        <Input
          placeholder="Search devices"
          icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ flex: '1 1 140px', minWidth: 140, maxWidth: 240 }}
        />
      </div>

      {error && <LoadError error={error} />}

      {!loaded ? (
        <div aria-busy="true" aria-label="Loading bookings" className="flex flex-col gap-3 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={20} />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="m-0 p-4 text-sm text-text-muted">
          {devices.length === 0 ? 'No devices to show.' : 'No device matches.'}
        </p>
      ) : (
        <div
          ref={box}
          className="max-h-[min(65vh,640px)] overflow-auto"
          // Its own scroll box, so the page never scrolls sideways (design system).
          role="region"
          aria-label={`Bookings, ${title}`}
          tabIndex={0}
        >
          <div className="relative" style={{ width: LABEL_W + width }}>
            <div
              className="sticky top-0 z-20 flex border-b border-line bg-raised"
              style={{ height: 28 }}
            >
              <div
                className="sticky left-0 z-10 flex-none border-r border-line bg-raised px-3 text-[11.5px] font-medium leading-7 text-text-muted"
                style={{ width: LABEL_W }}
              >
                Device
              </div>
              <div className="relative flex-none" style={{ width }}>
                {ticks.map((t) =>
                  span === 'day' ? (
                    <span
                      key={t}
                      className="tabnum absolute top-0 pl-1.5 text-[11px] leading-7 text-text-faint"
                      style={{ left: `${pct(t)}%` }}
                    >
                      {hourOnly(t)}
                    </span>
                  ) : (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setDay(t);
                        setSpan('day');
                      }}
                      className="tabnum absolute top-0 h-full truncate pl-1.5 text-left text-[11px] font-medium text-text-secondary hover:text-ink"
                      style={{ left: `${pct(t)}%`, width: DAY_W }}
                      title="Show this day"
                    >
                      {dayName(t)}
                    </button>
                  ),
                )}
              </div>
            </div>

            <div className="relative">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 z-0"
                style={{ left: LABEL_W, width }}
              >
                {ticks.map((t) => (
                  <span
                    key={t}
                    className="absolute inset-y-0 w-px bg-line"
                    style={{ left: `${pct(t)}%` }}
                  />
                ))}
                {now >= from && now < to && (
                  <span
                    className="absolute inset-y-0 z-10 w-px"
                    style={{ left: `${pct(now)}%`, background: 'var(--text-primary)' }}
                  />
                )}
              </div>
              <ul className="m-0 list-none p-0">
                {rows.map((r) => (
                  <CalendarRow
                    key={r.id}
                    row={r}
                    bars={barsByDevice.get(r.id) ?? []}
                    span={span}
                    from={from}
                    to={to}
                    ticks={ticks}
                    width={width}
                    now={now}
                    labelW={LABEL_W}
                    canBook={canBook}
                    openId={openId}
                    onOpen={(id) => setOpenId(id === openId ? null : id)}
                    onBook={(slot) => book(r.id, slot)}
                    onDay={(t) => {
                      setDay(t);
                      setSpan('day');
                    }}
                  />
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {open && (
        <BookingDetails
          booking={open}
          me={me.actor}
          can={can}
          onClose={() => setOpenId(null)}
          onCancelled={() => {
            setOpenId(null);
            void load();
          }}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
        <span>
          {canBook
            ? span === 'day'
              ? 'Select an empty hour, or drag across a row, to book it.'
              : 'Select a day to see its hours and book.'
            : 'Bookings of the devices you can see.'}
        </span>
        <span className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="h-3 w-px"
            style={{ background: 'var(--text-primary)' }}
          />
          Now · times in {tz}
        </span>
      </div>
    </div>
  );
}

function CalendarRow({
  row,
  bars,
  span,
  from,
  to,
  ticks,
  width,
  now,
  labelW,
  canBook,
  openId,
  onOpen,
  onBook,
  onDay,
}: {
  row: Row;
  bars: Bar[];
  span: Span;
  from: number;
  to: number;
  ticks: number[];
  width: number;
  now: number;
  labelW: number;
  canBook: boolean;
  openId: string | null;
  onOpen: (id: string) => void;
  onBook: (slot: { startsAt: number; endsAt: number }) => void;
  onDay: (dayStart: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x0: number; moved: boolean } | null>(null);
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const pctAt = (clientX: number) => {
    const box = track.current!.getBoundingClientRect();
    return ((clientX - box.left) / box.width) * 100;
  };

  // A mouse drag across empty time selects it; touch scrolls the box, and a tap uses the buttons.
  const onDown = (e: ReactPointerEvent) => {
    if (!canBook || span !== 'day' || e.pointerType !== 'mouse' || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-bar]')) return;
    drag.current = { x0: pctAt(e.clientX), moved: false };
  };
  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const x = pctAt(e.clientX);
    if (!d.moved && Math.abs(x - d.x0) * (width / 100) < 6) return;
    if (!d.moved) track.current!.setPointerCapture(e.pointerId);
    d.moved = true;
    setSel({ a: Math.min(d.x0, x), b: Math.max(d.x0, x) });
  };
  const onUp = (e: ReactPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    setSel(null);
    onBook(slotFromSelection(from, d.x0, pctAt(e.clientX), 15, to - from));
  };
  const pct = (t: number) => ((t - from) / (to - from)) * 100;

  return (
    <li className="flex border-b border-line" style={{ height: ROW_H }}>
      <div
        className="sticky left-0 z-10 flex flex-none items-center gap-2 border-r border-line bg-raised px-3"
        style={{ width: labelW }}
      >
        <span className="flex-none text-text-secondary">
          <PlatformBadge os={row.platform} size={12} />
        </span>
        <span className="min-w-0 truncate text-[13px] font-medium text-ink" title={row.udid}>
          {row.name}
        </span>
      </div>
      <div
        ref={track}
        className="relative flex-none select-none"
        style={{ width }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => {
          drag.current = null;
          setSel(null);
        }}
      >
        {canBook &&
          ticks.map((t, i) => {
            const end = i + 1 < ticks.length ? ticks[i + 1] : to;
            if (end <= now) return null;
            const label =
              span === 'day'
                ? `Book ${row.name} from ${clock(Math.max(t, now))}`
                : `Show ${dayName(t)} for ${row.name}`;
            return (
              <button
                key={t}
                type="button"
                aria-label={label}
                title={label}
                className="absolute inset-y-0 z-0 hover:bg-inset focus-visible:bg-inset"
                style={{ left: `${pct(t)}%`, width: `${pct(end) - pct(t)}%` }}
                onClick={() =>
                  span === 'day' ? onBook({ startsAt: t, endsAt: t + HOUR }) : onDay(t)
                }
              />
            );
          })}
        {sel && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1 z-10 rounded-control bg-inset"
            style={{
              left: `${sel.a}%`,
              width: `${sel.b - sel.a}%`,
              boxShadow: 'inset 0 0 0 1px var(--line-strong)',
            }}
          />
        )}
        {bars.map((bar) => {
          const color = STATE_COLOR[stateTone(bar.state)];
          const words = stateLabel(bar.state, bar.booking.delayReason);
          return (
            <button
              key={bar.id}
              type="button"
              data-bar
              aria-pressed={openId === bar.id}
              aria-label={`${bookerName(bar.booking)}, ${clock(bar.booking.startsAt)} to ${clock(bar.booking.endsAt)}, ${words}`}
              title={`${bar.label} · ${clock(bar.booking.startsAt)}–${clock(bar.booking.endsAt)}`}
              onClick={() => onOpen(bar.id)}
              className="absolute inset-y-1 z-10 flex min-w-[8px] items-center gap-1.5 overflow-hidden px-2 text-left text-xs font-medium text-ink"
              style={{
                left: `${bar.leftPct}%`,
                width: `${bar.widthPct}%`,
                background: `color-mix(in srgb, ${color} 14%, var(--surface-raised))`,
                boxShadow: `inset 0 0 0 ${openId === bar.id ? 2 : 1}px color-mix(in srgb, ${color} ${openId === bar.id ? 70 : 35}%, transparent)`,
                borderRadius: `${bar.continuesBefore ? 0 : 6}px ${bar.continuesAfter ? 0 : 6}px ${bar.continuesAfter ? 0 : 6}px ${bar.continuesBefore ? 0 : 6}px`,
                opacity: bar.state === 'ended' || bar.state === 'missed' ? 0.75 : 1,
              }}
            >
              <StatusDot color={color} size={6} />
              <span className="truncate">{bar.label}</span>
            </button>
          );
        })}
      </div>
    </li>
  );
}

function BookingDetails({
  booking: b,
  me,
  can,
  onClose,
  onCancelled,
}: {
  booking: Booking;
  me: { type: string; id: string };
  can: (perm: string) => boolean;
  onClose: () => void;
  onCancelled: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEscapeToClose(onClose);
  const mine = b.ownerType === me.type && b.ownerId === me.id;
  const cancel = async () => {
    setBusy(true);
    setErr(null);
    try {
      await cancelBooking(b.id);
      onCancelled();
    } catch (e) {
      setErr(bookingErrorText(e as ApiError));
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="Booking"
      className="flex flex-wrap items-start gap-x-6 gap-y-3 border-t border-line bg-canvas px-4 py-3"
    >
      <dl
        className="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]"
        // Wraps the actions under it on a phone rather than squeezing the words.
        style={{ flex: '1 1 16rem' }}
      >
        <dt className="text-text-muted">Device</dt>
        <dd className="m-0 truncate font-medium text-ink">
          {b.deviceName ?? b.udid} <span className="mono text-xs text-text-faint">{b.udid}</span>
        </dd>
        <dt className="text-text-muted">Booked by</dt>
        <dd className="m-0 truncate">
          {bookerName(b)}
          {mine && <span className="text-xs text-text-muted"> (you)</span>}
        </dd>
        <dt className="text-text-muted">When</dt>
        <dd className="tabnum m-0">
          {shortWhen(b.startsAt)} to {shortWhen(b.endsAt)}
        </dd>
        <dt className="text-text-muted">State</dt>
        <dd className="m-0 inline-flex items-center gap-1.5">
          <StatusDot color={STATE_COLOR[stateTone(b.state)]} size={8} />
          {stateLabel(b.state, b.delayReason)}
        </dd>
        {b.note && (
          <>
            <dt className="text-text-muted">Note</dt>
            <dd className="m-0 break-words">{b.note}</dd>
          </>
        )}
      </dl>
      <div className="flex items-center gap-1.5">
        {mayCancel(b, me, can) &&
          (confirm ? (
            <>
              <Btn variant="ghost" size="sm" onClick={() => setConfirm(false)} disabled={busy}>
                Keep
              </Btn>
              <Btn variant="primary" size="sm" onClick={() => void cancel()} disabled={busy}>
                {busy ? 'Cancelling…' : 'Cancel booking'}
              </Btn>
            </>
          ) : (
            <Btn variant="outline" size="sm" onClick={() => setConfirm(true)}>
              {b.state === 'active' ? 'End and cancel' : 'Cancel booking'}
            </Btn>
          ))}
        <Btn variant="ghost" size="sm" onClick={onClose} title="Close" icon={<IconX size={14} />} />
      </div>
      {err && <FieldError style={{ flexBasis: '100%' }}>{err}</FieldError>}
    </section>
  );
}
