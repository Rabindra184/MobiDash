import { expect } from 'chai';
import { reconnectDelayMs } from '../../web/src/reconnect';

describe('Screen reconnection back-off (reconnect.ts)', () => {
  it('waits 1, 2, 4, 8 and 16 seconds, then every 30', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(reconnectDelayMs)).to.deep.equal([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });

  it('treats a negative count as none', () => {
    expect(reconnectDelayMs(-3)).to.equal(1_000);
  });
});
