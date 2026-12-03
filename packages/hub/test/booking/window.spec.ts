import { expect } from 'chai';
import {
  QUIET_MS_DEFAULT,
  SOON_MS,
  bookedAheadSql,
  bookedSoonSql,
  bookingQuietMsFromEnv,
} from '../../src/booking/window';

describe('booking quiet window', () => {
  const env = (v?: string): NodeJS.ProcessEnv =>
    v === undefined ? {} : { XENON_BOOKING_QUIET_MINUTES: v };

  it('defaults to 15 minutes when unset', () => {
    expect(bookingQuietMsFromEnv(env())).to.equal(900000);
    expect(QUIET_MS_DEFAULT).to.equal(900000);
    expect(SOON_MS).to.equal(7200000);
  });
  it('reads minutes from the environment, 0 included', () => {
    expect(bookingQuietMsFromEnv(env('30'))).to.equal(1800000);
    expect(bookingQuietMsFromEnv(env('0'))).to.equal(0);
    expect(bookingQuietMsFromEnv(env('120'))).to.equal(7200000);
  });
  it('falls back to the default for out-of-range or unreadable values', () => {
    expect(bookingQuietMsFromEnv(env('121'))).to.equal(900000);
    expect(bookingQuietMsFromEnv(env('x'))).to.equal(900000);
    expect(bookingQuietMsFromEnv(env('-1'))).to.equal(900000);
    expect(bookingQuietMsFromEnv(env('1.5'))).to.equal(900000);
  });

  it('builds the booked-ahead fragment without an owner clause by default', () => {
    const sql = bookedAheadSql({ device: 'd.id', horizonMs: '$2', quietMs: '$3' });
    expect(sql).to.include('device_bookings');
    expect(sql).to.include('d.id');
    expect(sql).to.include('$2');
    expect(sql).to.include('$3');
    expect(sql).to.not.include('owner_type');
  });
  it('excludes the named owner when given', () => {
    const sql = bookedAheadSql({
      device: 'd.id',
      horizonMs: '$2',
      quietMs: '$3',
      exceptOwnerType: '$4',
      exceptOwnerId: '$5',
    });
    expect(sql).to.include('$4');
    expect(sql).to.include('$5');
  });
  it('builds the booked-soon fragment for ordering', () => {
    const sql = bookedSoonSql('d.id');
    expect(sql).to.include('d.id');
    expect(sql).to.include(String(SOON_MS));
  });
});
