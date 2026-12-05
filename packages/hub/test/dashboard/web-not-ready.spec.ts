import { expect } from 'chai';
import { notReadyMessage } from '../../web/src/notReady';

describe('Why a device is not ready (notReady.ts)', () => {
  it('words each code the Node sends', () => {
    expect(
      ['unauthorized', 'offline', 'no_permissions', 'recovery', 'starting'].map((code) =>
        notReadyMessage('NOT_READY', code),
      ),
    ).to.deep.equal([
      'Allow USB debugging on the phone',
      "The phone isn't answering. Reconnect the cable",
      'The Node has no permission to use this USB device',
      'Restart the phone normally',
      'Reading phone details',
    ]);
  });

  it('says nothing without a code it knows, or for a device that is not "not ready"', () => {
    expect(notReadyMessage('NOT_READY', 'something_newer')).to.equal(null);
    expect(notReadyMessage('NOT_READY', 'constructor')).to.equal(null);
    expect(notReadyMessage('NOT_READY', null)).to.equal(null);
    expect(notReadyMessage('DISCONNECTED', 'unauthorized')).to.equal(null);
    expect(notReadyMessage('CONNECTED', 'unauthorized')).to.equal(null);
  });
});
