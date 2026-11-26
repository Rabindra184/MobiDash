/** The plugin's lease filters, read once and turned into the lease query's criteria (ADR-0030). */
import { expect } from 'chai';
import { SdkLeaseError, criteriaOf, parseFilters } from '../../src/lease/SdkLeaseService';

const CREATOR = { type: 'user', id: 'ci' };

const refused = (raw: unknown): string => {
  try {
    parseFilters(raw, 'filters');
  } catch (err) {
    expect(err).to.be.instanceOf(SdkLeaseError);
    expect((err as SdkLeaseError).status).to.equal(400);
    return (err as Error).message;
  }
  throw new Error('expected a refusal');
};

describe('SDK lease filters', () => {
  it('needs a platform in lowercase, as the plugin does', () => {
    expect(refused({})).to.contain('filters.platform required');
    expect(refused({ platform: 'Android' })).to.contain('lowercase');
    expect(refused(null)).to.contain('filters.platform');
  });

  it('reads every filter the plugin documents and ignores the team', () => {
    const filters = parseFilters(
      {
        platform: 'android',
        udid: 'pixel',
        host: 'linux-1',
        deviceType: 'real',
        tags: ['lab', 'lab'],
        excludeTags: ['authoring'],
        sdk: '14',
        minSDK: 13,
        maxSDK: '15',
        deviceName: 'Pixel 9',
        teamId: 'ignored',
      },
      'filters',
    );
    expect(filters).to.deep.equal({
      platform: 'android',
      udid: 'pixel',
      host: 'linux-1',
      deviceType: 'real',
      tags: ['lab'],
      excludeTags: ['authoring'],
      platformVersion: '14',
      minSDK: '13',
      maxSDK: '15',
      deviceName: 'Pixel 9',
    });
  });

  it('lets platformVersion win over its sdk alias, and refuses what is not a version', () => {
    expect(parseFilters({ platform: 'ios', platformVersion: '17.4', sdk: '16' }, 'f')).to.include({
      platformVersion: '17.4',
    });
    expect(refused({ platform: 'ios', sdk: 'seventeen' })).to.contain('dotted numbers');
    expect(refused({ platform: 'ios', deviceType: 'tablet' })).to.contain('deviceType');
  });

  it('reads a version as that version at both bounds, inside any min and max', () => {
    expect(criteriaOf({ platform: 'android', platformVersion: '14' }, CREATOR)).to.include({
      minVersion: '14',
      maxVersion: '14',
    });
    // The tighter bound wins on each side.
    expect(
      criteriaOf(
        { platform: 'android', platformVersion: '14', minSDK: '15', maxSDK: '13' },
        CREATOR,
      ),
    ).to.include({ minVersion: '15', maxVersion: '13' });
    expect(criteriaOf({ platform: 'android', minSDK: '12' }, CREATOR)).to.include({
      minVersion: '12',
    });
    expect(criteriaOf({ platform: 'android', minSDK: '12' }, CREATOR)).to.not.have.property(
      'maxVersion',
    );
  });

  it('keeps the creator, so a pooled device goes only to a member of its pool', () => {
    expect(criteriaOf({ platform: 'ios' }, CREATOR).creator).to.deep.equal(CREATOR);
  });
});
