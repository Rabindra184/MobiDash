import { expect } from 'chai';
import * as sinon from 'sinon';
import { withDeviceTimeout } from '../../src/device-managers/AndroidDeviceManager';

describe('AndroidDeviceManager', () => {
  describe('withDeviceTimeout', () => {
    it('should resolve with the value if the promise resolves within the timeout', async () => {
      const fast = Promise.resolve('result');
      const result = await withDeviceTimeout(fast, 1000);
      expect(result).to.equal('result');
    });

    it('should resolve with undefined if the promise exceeds the timeout', async () => {
      const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 500));
      const result = await withDeviceTimeout(slow, 50);
      expect(result).to.be.undefined;
    });

    it('should resolve with undefined if the promise rejects', async () => {
      const failing = Promise.reject(new Error('adb crashed'));
      const result = await withDeviceTimeout(failing, 1000);
      expect(result).to.be.undefined;
    });
  });
});
