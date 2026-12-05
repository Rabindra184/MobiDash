import { expect } from 'chai';
import { poolBody, poolErrorText } from '../../web/src/poolModel';

const form = (patch: object = {}) => ({
  name: 'payments-phones',
  description: '',
  devices: [] as string[],
  members: [] as { type: 'user' | 'service_account' | 'team'; id: string }[],
  ...patch,
});

describe('dashboard: device pools', () => {
  it('needs a name the Hub accepts', () => {
    expect(poolBody(form({ name: '  ' }))).to.deep.equal({ error: 'Give the pool a name.' });
    const bad = poolBody(form({ name: 'has space' }));
    expect('error' in bad && bad.error).to.contain('letters, digits');
    expect(poolBody(form({ name: '  qa  ' }))).to.deep.include({
      body: { name: 'qa', devices: [], members: [] },
    });
  });

  it('drops duplicate devices and members and leaves an empty description out', () => {
    const out = poolBody(
      form({
        description: '  ',
        devices: ['u1', 'u1', 'u2'],
        members: [
          { type: 'team', id: 't1' },
          { type: 'team', id: 't1' },
          { type: 'user', id: 'p1' },
        ],
      }),
    );
    expect(out).to.deep.equal({
      body: {
        name: 'payments-phones',
        devices: ['u1', 'u2'],
        members: [
          { type: 'team', id: 't1' },
          { type: 'user', id: 'p1' },
        ],
      },
    });
    const described = poolBody(form({ description: ' For the payments team ' }));
    expect('body' in described && described.body.description).to.equal('For the payments team');
  });

  it('keeps a bootstrap member when a pool is saved again', () => {
    const out = poolBody(form({ members: [{ type: 'bootstrap', id: 'bootstrap' }] }));
    expect('body' in out && out.body.members).to.deep.equal([
      { type: 'bootstrap', id: 'bootstrap' },
    ]);
  });

  it('refuses a description over 500 characters', () => {
    const out = poolBody(form({ description: 'x'.repeat(501) }));
    expect('error' in out && out.error).to.contain('500');
  });

  it('names what clashed when the Hub refuses', () => {
    expect(poolErrorText({ error: 'device_in_another_pool', devices: ['u1'] })).to.contain('u1');
    expect(poolErrorText({ error: 'name_taken' })).to.contain('already');
    expect(
      poolErrorText({ error: 'unknown_member', members: [{ type: 'team', id: 't9' }] }),
    ).to.contain('no longer exist');
    expect(poolErrorText({ error: 'unknown_device', devices: ['zz'] })).to.contain('zz');
    expect(poolErrorText({ error: 'odd', message: 'Something else' })).to.equal('Something else');
  });
});
