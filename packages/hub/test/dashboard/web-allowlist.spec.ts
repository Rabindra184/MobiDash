import { expect } from 'chai';
import { formatAllowlist, parseAllowlistText } from '../../web/src/allowlistModel';

describe('dashboard IP allowlist editor (ADR-0053)', () => {
  it('reads one entry per line: the address, then an optional label; comments and blanks ignored', () => {
    expect(
      parseAllowlistText(
        '203.0.113.0/24 Office  London\n\n# VPN below\n2001:db8::/32\n  10.0.0.1  ',
      ),
    ).to.deep.equal([
      { cidr: '203.0.113.0/24', label: 'Office London' },
      { cidr: '2001:db8::/32' },
      { cidr: '10.0.0.1' },
    ]);
  });

  it('writes entries back as the same text', () => {
    const entries = [{ cidr: '203.0.113.0/24', label: 'Office' }, { cidr: '::1/128' }];
    expect(parseAllowlistText(formatAllowlist(entries))).to.deep.equal(entries);
  });
});
