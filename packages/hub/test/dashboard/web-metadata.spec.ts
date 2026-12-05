import { expect } from 'chai';
import { metadataFromRows, rowsFromMetadata } from '../../web/src/metadataModel';

const err = (rows: { key: string; value: string }[]) => {
  const out = metadataFromRows(rows);
  return 'error' in out ? out.error : '';
};

describe('dashboard: device metadata', () => {
  it('turns rows into metadata, ignoring blank rows and trimming keys', () => {
    expect(
      metadataFromRows([
        { key: ' shelf ', value: 'B2' },
        { key: '', value: '' },
        { key: 'owner', value: 'payments' },
      ]),
    ).to.deep.equal({ metadata: { shelf: 'B2', owner: 'payments' } });
  });

  it('refuses metadata over the limits, naming each limit', () => {
    const many = Array.from({ length: 33 }, (_, i) => ({ key: `k${i}`, value: 'v' }));
    expect(err(many)).to.contain('32');
    expect(err([{ key: 'k'.repeat(65), value: 'v' }])).to.contain('64');
    expect(err([{ key: 'k', value: 'v'.repeat(257) }])).to.contain('256');
    expect(err([{ key: '', value: 'orphan' }])).to.contain('name');
    expect(
      err([
        { key: 'shelf', value: 'B2' },
        { key: 'shelf', value: 'B3' },
      ]),
    ).to.contain('shelf');
  });

  it('round-trips, with rows sorted by key', () => {
    const m = { zone: 'east', shelf: 'B2', owner: 'payments' };
    expect(rowsFromMetadata(m).map((r) => r.key)).to.deep.equal(['owner', 'shelf', 'zone']);
    expect(metadataFromRows(rowsFromMetadata(m))).to.deep.equal({ metadata: m });
    expect(metadataFromRows([])).to.deep.equal({ metadata: {} });
  });
});
