import { expect } from 'chai';
import {
  DELAY_REASONS,
  BOOKING_STATES,
  addDays,
  bookingErrorText,
  layoutDay,
  layoutRange,
  mayCancel,
  slotFromInputs,
  slotFromSelection,
  slotProblem,
  startOfDay,
  stateLabel,
  stateTone,
  warningText,
  inputsOf,
  type Booking,
} from '../../web/src/bookingModel';
import { dashboardEventOf, DashboardEvents } from '../../web/src/liveEvents';

const H = 3_600_000;
const M = 60_000;

function booking(over: Partial<Booking> = {}): Booking {
  return {
    id: 'b1',
    deviceId: 'd1',
    udid: 'u1',
    host: 'h1',
    deviceName: 'Pixel 8',
    platform: 'android',
    ownerType: 'user',
    ownerId: 'u-asha',
    ownerName: 'Asha',
    teamId: null,
    startsAt: 0,
    endsAt: 0,
    state: 'scheduled',
    delayReason: null,
    note: null,
    leaseId: null,
    ...over,
  };
}

describe('dashboard bookings model', () => {
  describe('startOfDay and addDays', () => {
    it('finds the local midnight of the viewer’s time zone', () => {
      // 12:00 UTC on 3 Dec is 17:30 in Kolkata; that day began at 18:30 UTC on 2 Dec.
      expect(startOfDay(Date.UTC(2026, 11, 3, 12), 'Asia/Kolkata')).to.equal(
        Date.UTC(2026, 11, 2, 18, 30),
      );
      expect(startOfDay(Date.UTC(2026, 11, 3, 12), 'UTC')).to.equal(Date.UTC(2026, 11, 3));
    });

    it('gives a day the clocks change on its real length', () => {
      // New York springs forward on 8 March 2026: that day is 23 hours long.
      const d = startOfDay(Date.UTC(2026, 2, 8, 17), 'America/New_York');
      expect(d).to.equal(Date.UTC(2026, 2, 8, 5));
      expect(addDays(d, 1, 'America/New_York') - d).to.equal(23 * H);
      expect(addDays(d, 7, 'America/New_York') - addDays(d, 1, 'America/New_York')).to.equal(
        6 * 24 * H,
      );
    });
  });

  describe('layoutDay', () => {
    const tz = 'Asia/Kolkata';
    const day = Date.UTC(2026, 11, 2, 18, 30); // midnight 3 Dec in Kolkata

    it('places a bar by the viewer’s clock', () => {
      const rows = layoutDay([booking({ startsAt: day + 10 * H, endsAt: day + 12 * H })], day, tz);
      expect(rows).to.have.length(1);
      expect(rows[0].deviceId).to.equal('d1');
      const bar = rows[0].bars[0];
      expect(bar.id).to.equal('b1');
      expect(bar.leftPct).to.be.closeTo((10 / 24) * 100, 1e-9);
      expect(bar.widthPct).to.be.closeTo((2 / 24) * 100, 1e-9);
      expect(bar.label).to.equal('Asha');
      expect(bar.state).to.equal('scheduled');
    });

    it('moves the bar when the viewer is in another time zone', () => {
      const b = booking({ startsAt: Date.UTC(2026, 11, 3, 10), endsAt: Date.UTC(2026, 11, 3, 11) });
      const utc = layoutDay([b], Date.UTC(2026, 11, 3), 'UTC')[0].bars[0];
      const ist = layoutDay([b], day, tz)[0].bars[0];
      expect(utc.leftPct).to.be.closeTo((10 / 24) * 100, 1e-9);
      expect(ist.leftPct).to.be.closeTo((15.5 / 24) * 100, 1e-9);
    });

    it('clips a booking that crosses midnight to the day shown', () => {
      const b = booking({ startsAt: day + 23 * H, endsAt: day + 25 * H });
      const today = layoutDay([b], day, tz)[0].bars[0];
      expect(today.leftPct).to.be.closeTo((23 / 24) * 100, 1e-9);
      expect(today.widthPct).to.be.closeTo((1 / 24) * 100, 1e-9);
      expect(today.continuesAfter).to.equal(true);
      expect(today.continuesBefore).to.equal(false);
      const tomorrow = layoutDay([b], addDays(day, 1, tz), tz)[0].bars[0];
      expect(tomorrow.leftPct).to.equal(0);
      expect(tomorrow.widthPct).to.be.closeTo((1 / 24) * 100, 1e-9);
      expect(tomorrow.continuesBefore).to.equal(true);
    });

    it('leaves out bookings outside the day and cancelled ones, which free the slot', () => {
      const rows = layoutDay(
        [
          booking({ id: 'yesterday', startsAt: day - 3 * H, endsAt: day - H }),
          booking({ id: 'gone', startsAt: day + H, endsAt: day + 2 * H, state: 'cancelled' }),
          booking({ id: 'kept', startsAt: day + H, endsAt: day + 2 * H, state: 'ended' }),
        ],
        day,
        tz,
      );
      expect(rows.flatMap((r) => r.bars.map((b) => b.id))).to.deep.equal(['kept']);
    });

    it('groups bars by device, in start order, and says the state in words beside the name', () => {
      const rows = layoutDay(
        [
          booking({
            id: 'late',
            deviceId: 'd2',
            ownerName: 'Tom',
            startsAt: day + 11 * H,
            endsAt: day + 12 * H,
            state: 'delayed',
            delayReason: 'in_use',
          }),
          booking({ id: 'b', startsAt: day + 14 * H, endsAt: day + 15 * H }),
          booking({ id: 'a', startsAt: day + 9 * H, endsAt: day + 10 * H }),
        ],
        day,
        tz,
      );
      const d1 = rows.find((r) => r.deviceId === 'd1')!;
      expect(d1.bars.map((b) => b.id)).to.deep.equal(['a', 'b']);
      const d2 = rows.find((r) => r.deviceId === 'd2')!;
      expect(d2.bars[0].label).to.equal('Tom · Late — device in use');
    });

    it('names a booker who left the organisation without their id', () => {
      const rows = layoutDay(
        [booking({ ownerName: null, startsAt: day + H, endsAt: day + 2 * H })],
        day,
        tz,
      );
      expect(rows[0].bars[0].label).to.equal('Former member');
    });

    it('lays out a week the same way, over seven days', () => {
      const week = addDays(day, 7, tz);
      const rows = layoutRange(
        [booking({ startsAt: addDays(day, 1, tz), endsAt: addDays(day, 1, tz) + 12 * H })],
        day,
        week,
      );
      expect(rows[0].bars[0].leftPct).to.be.closeTo((1 / 7) * 100, 1e-9);
      expect(rows[0].bars[0].widthPct).to.be.closeTo((0.5 / 7) * 100, 1e-9);
    });
  });

  describe('slotFromSelection', () => {
    const day = Date.UTC(2026, 11, 3);

    it('snaps a stretch to quarter hours, outward', () => {
      // 10:07 to 11:52 → 10:00 to 12:00
      const s = slotFromSelection(day, ((10 + 7 / 60) / 24) * 100, ((11 + 52 / 60) / 24) * 100);
      expect(s).to.deep.equal({ startsAt: day + 10 * H, endsAt: day + 12 * H });
    });

    it('takes a stretch dragged right to left', () => {
      const s = slotFromSelection(day, (12 / 24) * 100, (10 / 24) * 100);
      expect(s).to.deep.equal({ startsAt: day + 10 * H, endsAt: day + 12 * H });
    });

    it('is at least one step long', () => {
      const p = ((9 + 20 / 60) / 24) * 100;
      expect(slotFromSelection(day, p, p)).to.deep.equal({
        startsAt: day + 9 * H + 15 * M,
        endsAt: day + 9 * H + 30 * M,
      });
    });

    it('stays inside the day and at most eight hours long', () => {
      expect(slotFromSelection(day, -5, 120)).to.deep.equal({
        startsAt: day,
        endsAt: day + 8 * H,
      });
      expect(slotFromSelection(day, 99.99, 100)).to.deep.equal({
        startsAt: day + 24 * H - 15 * M,
        endsAt: day + 24 * H,
      });
    });

    it('takes another step and span (a week, by the hour)', () => {
      const s = slotFromSelection(day, (1.5 / 7) * 100, (1.5 / 7) * 100, 60, 7 * 24 * H);
      expect(s).to.deep.equal({ startsAt: day + 36 * H, endsAt: day + 37 * H });
    });
  });

  describe('stateLabel and stateTone', () => {
    it('has words for every state and every delay reason', () => {
      for (const state of BOOKING_STATES) {
        expect(stateLabel(state, null), state).to.match(/^[A-Z][a-z]/);
        for (const reason of DELAY_REASONS) {
          const words = stateLabel(state, reason);
          expect(words, `${state} ${reason}`).not.to.include('_');
        }
      }
      expect(stateLabel('scheduled', null)).to.equal('Booked');
      expect(stateLabel('active', null)).to.equal('Started');
      expect(stateLabel('ended', null)).to.equal('Ended');
      expect(stateLabel('cancelled', null)).to.equal('Cancelled');
      expect(stateLabel('delayed', null)).to.equal('Late');
      expect(stateLabel('delayed', 'in_use')).to.equal('Late — device in use');
      expect(stateLabel('delayed', 'offline')).to.equal('Late — device offline');
      expect(stateLabel('delayed', 'maintenance')).to.equal('Late — device in maintenance');
      expect(stateLabel('delayed', 'quarantined')).to.equal('Late — device quarantined');
      expect(stateLabel('delayed', 'team_limit')).to.equal('Late — team at its device limit');
      expect(stateLabel('delayed', 'not_allowed')).to.equal('Late — booker no longer allowed');
      expect(stateLabel('missed', 'offline')).to.equal('Missed — device offline');
      expect(stateLabel('missed', null)).to.equal('Missed');
    });

    it('never shows a code it does not know', () => {
      expect(stateLabel('delayed', 'some_new_reason')).to.equal('Late');
      expect(stateLabel('weird' as any, null)).to.equal('Unknown');
    });

    it('gives each state a tone', () => {
      expect(stateTone('scheduled')).to.equal('held');
      expect(stateTone('active')).to.equal('busy');
      expect(stateTone('delayed')).to.equal('warn');
      expect(stateTone('missed')).to.equal('error');
      expect(stateTone('ended')).to.equal('off');
      expect(stateTone('cancelled')).to.equal('off');
    });
  });

  describe('bookingErrorText', () => {
    const fmt = (ms: number) => `T${ms}`;
    const iso = '2026-12-03T14:00:00.000Z';
    const at = Date.parse(iso);

    it('says each refusal in words, never as a code', () => {
      expect(bookingErrorText({ code: 'overlaps_booking' }, fmt)).to.equal(
        'Someone has booked that device then',
      );
      expect(
        bookingErrorText(
          {
            code: 'overlaps_booking',
            detail:
              'the slot overlaps another booking; a slot must start at least 15 minutes after ' +
              'the previous booking ends',
          },
          fmt,
        ),
      ).to.equal(
        'Someone has booked that device then; a slot must start at least 15 minutes after ' +
          'the previous booking ends',
      );
      expect(
        bookingErrorText(
          { code: 'overlaps_booking', detail: 'you have booked that device then' },
          fmt,
        ),
      ).to.equal('You have booked that device then');
      expect(bookingErrorText({ code: 'busy' }, fmt)).to.equal('The device is in use right now');
      expect(bookingErrorText({ code: 'too_many_bookings' }, fmt)).to.equal(
        'You already have 10 upcoming bookings',
      );
      expect(
        bookingErrorText({ code: 'booked', detail: `The device is booked from ${iso}` }, fmt),
      ).to.equal(`Someone has booked that device from T${at}`);
      expect(
        bookingErrorText(
          {
            code: 'booked',
            detail: `the device is held until ${iso}, past the slot's quiet window`,
          },
          fmt,
        ),
      ).to.equal(`The device is held until T${at}, too close to the start`);
      expect(bookingErrorText({ code: 'booked' }, fmt)).to.equal('Someone has booked that device');
      expect(
        bookingErrorText({ code: 'bad_state', detail: 'the booking is already ended' }, fmt),
      ).to.equal('That booking has already ended');
      expect(bookingErrorText({ code: 'not_found' }, fmt)).to.equal(
        'That booking or device is gone, or hidden from you',
      );
      expect(bookingErrorText({ code: 'not_allowed', status: 403 }, fmt)).to.match(/^You/);
      expect(
        bookingErrorText({ code: 'bad_request', detail: 'endsAt must be after startsAt' }, fmt),
      ).to.equal('EndsAt must be after startsAt');
    });

    it('falls back to the Hub’s sentence, then a plain one', () => {
      expect(bookingErrorText({ detail: 'something odd' }, fmt)).to.equal('Something odd');
      expect(bookingErrorText({}, fmt)).to.equal('The Hub refused the booking');
      expect(bookingErrorText({ status: 403, permission: 'reservations:own' }, fmt)).to.equal(
        'You need permission to book devices (reservations:own)',
      );
    });

    it('says a team-limit warning in words', () => {
      expect(warningText('team_limit')).to.match(/team/i);
      expect(warningText('team_limit')).not.to.include('_');
      expect(warningText('new_thing')).to.equal('');
    });
  });

  describe('slot from the dialog’s fields', () => {
    it('reads date, start and end in the viewer’s clock, crossing midnight when end ≤ start', () => {
      const same = slotFromInputs('2026-12-03', '14:00', '16:30')!;
      expect(same.endsAt - same.startsAt).to.equal(2.5 * H);
      expect(new Date(same.startsAt).getHours()).to.equal(14);
      const over = slotFromInputs('2026-12-03', '23:00', '01:00')!;
      expect(over.endsAt - over.startsAt).to.equal(2 * H);
      expect(new Date(over.endsAt).getDate()).to.equal(4);
      expect(slotFromInputs('', '10:00', '11:00')).to.equal(null);
      expect(slotFromInputs('2026-12-03', '25:00', '11:00')).to.equal(null);
    });

    it('fills the fields back from a slot', () => {
      const s = slotFromInputs('2026-12-03', '09:15', '10:45')!;
      expect(inputsOf(s.startsAt, s.endsAt)).to.deep.equal({
        date: '2026-12-03',
        start: '09:15',
        end: '10:45',
      });
    });

    it('names the limit a slot breaks', () => {
      const now = Date.UTC(2026, 11, 3, 9);
      expect(slotProblem(now + H, now + 2 * H, now)).to.equal(null);
      expect(slotProblem(now + H, now + H + 10 * M, now)).to.equal(
        'A booking is at least 15 minutes long',
      );
      expect(slotProblem(now + H, now + 10 * H, now)).to.equal('A booking is at most 8 hours long');
      expect(slotProblem(now - 3 * H, now - H, now)).to.equal('That time has passed');
      expect(slotProblem(now + 15 * 24 * H, now + 15 * 24 * H + H, now)).to.equal(
        'Book at most 14 days ahead',
      );
    });
  });

  describe('mayCancel', () => {
    const me = { type: 'user', id: 'u-asha' };
    const yes = () => true;
    const only =
      (...ps: string[]) =>
      (p: string) =>
        ps.includes(p);

    it('lets the booker cancel an open booking, or anyone who maintains devices', () => {
      expect(mayCancel(booking(), me, only('reservations:own'))).to.equal(true);
      expect(mayCancel(booking({ ownerId: 'u-tom' }), me, only('reservations:own'))).to.equal(
        false,
      );
      expect(
        mayCancel(booking({ ownerId: 'u-tom' }), me, only('reservations:own', 'devices:maintain')),
      ).to.equal(true);
      expect(mayCancel(booking(), me, only())).to.equal(false);
      expect(
        mayCancel(booking({ ownerType: 'service_account' }), me, only('reservations:own')),
      ).to.equal(false);
    });

    it('never offers to cancel a booking that is over', () => {
      for (const state of ['ended', 'missed', 'cancelled'] as const) {
        expect(mayCancel(booking({ state }), me, yes), state).to.equal(false);
      }
      for (const state of ['scheduled', 'delayed', 'active'] as const) {
        expect(mayCancel(booking({ state }), me, yes), state).to.equal(true);
      }
    });
  });

  describe('live events', () => {
    it('maps every booking event onto one the calendar listens for', () => {
      for (const kind of ['started', 'delayed', 'missed', 'ended', 'cancelled']) {
        const e = dashboardEventOf({
          type: `booking.${kind}`,
          bookingId: 'b1',
          deviceId: 'd1',
          udid: 'u1',
          deviceName: 'Pixel 8',
          bookedBy: 'Asha',
          reason: kind === 'delayed' ? 'in_use' : null,
        });
        expect(e?.event, kind).to.equal(DashboardEvents.BOOKING_CHANGED);
        expect(e?.payload).to.include({ id: 'b1', deviceId: 'd1', state: kind, bookedBy: 'Asha' });
      }
    });
  });
});
