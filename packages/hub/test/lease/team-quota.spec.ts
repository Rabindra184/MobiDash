/**
 * Team device limits (docs/adr/0046): the rules that need no database. Which team a grant is
 * charged to is decided in SQL and covered by team-device-limits.pg.spec.ts.
 */
import { expect } from 'chai';
import { groupQuota, type Charge } from '../../src/teams/access';
import { parseMaxDevices, TeamError } from '../../src/teams/TeamService';

const charge = (over: Partial<Charge> = {}): Charge => ({
  chargedTeam: 't1',
  teamLimit: 2,
  teamInUse: 0,
  counted: false,
  ...over,
});

describe('team device limits', () => {
  describe('groupQuota', () => {
    it('lets a group in while every charged team stays within its limit', () => {
      expect(groupQuota([charge(), charge()])).to.deep.equal({ within: true, fits: true });
    });

    it('counts each device not yet charged to the team against what the team holds', () => {
      expect(groupQuota([charge({ teamInUse: 1 }), charge({ teamInUse: 1 })])).to.deep.equal({
        within: false,
        fits: true,
      });
    });

    it('says a group that needs more devices than the limit could never fit', () => {
      expect(groupQuota([charge(), charge(), charge()])).to.deep.equal({
        within: false,
        fits: false,
      });
    });

    it('adds nothing for a device already counted, uncharged, or of a team without a limit', () => {
      expect(
        groupQuota([
          charge({ teamInUse: 2, counted: true }),
          charge({ chargedTeam: null, teamLimit: null }),
          charge({ chargedTeam: 't2', teamLimit: null, teamInUse: 50 }),
        ]),
      ).to.deep.equal({ within: true, fits: true });
    });

    it('keeps teams apart', () => {
      expect(
        groupQuota([
          charge({ chargedTeam: 'a', teamLimit: 1 }),
          charge({ chargedTeam: 'b', teamLimit: 1 }),
        ]),
      ).to.deep.equal({ within: true, fits: true });
    });
  });

  describe('parseMaxDevices', () => {
    it('takes null for no limit and whole numbers from 0', () => {
      expect(parseMaxDevices(null)).to.equal(null);
      expect(parseMaxDevices(0)).to.equal(0);
      expect(parseMaxDevices(12)).to.equal(12);
    });

    it('refuses anything else as invalid_request', () => {
      for (const bad of [-1, 1.5, '3', undefined, Number.NaN, 100_001, {}]) {
        expect(() => parseMaxDevices(bad), String(bad))
          .to.throw(TeamError)
          .with.property('code', 'invalid_request');
      }
    });
  });
});
