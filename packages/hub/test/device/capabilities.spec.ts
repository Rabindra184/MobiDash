import { expect } from 'chai';
import { deviceSupports, parseCapabilities } from '../../src/device/capabilities';

describe('Device capabilities (ADR-0019)', () => {
  it('reads a stored list and treats anything else as unknown', () => {
    expect(parseCapabilities('["app.install","device.screenshot"]')).to.deep.equal([
      'app.install',
      'device.screenshot',
    ]);
    expect(parseCapabilities('[]')).to.deep.equal([]);
    for (const unknown of [null, undefined, '', 'not json', '{"a":1}', '[1,2]']) {
      expect(parseCapabilities(unknown), String(unknown)).to.equal(null);
    }
  });

  it('allows what the list holds, everything when it is unknown, nothing the Node does not run', () => {
    expect(deviceSupports('["device.screenshot"]', 'device.screenshot')).to.equal(true);
    expect(deviceSupports('["app.install"]', 'device.screenshot')).to.equal(false);
    // An empty list is a device that can do none of it, not an unknown one.
    expect(deviceSupports('[]', 'device.screenshot')).to.equal(false);
    expect(deviceSupports(null, 'device.screenshot')).to.equal(true);
    expect(deviceSupports(null, 'device.screenshot', false)).to.equal(false);
    expect(deviceSupports('["device.screenshot"]', 'device.screenshot', false)).to.equal(false);
  });
});
