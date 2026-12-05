import { expect } from 'chai';
import { deviceKey } from '../../web/src/inputKeys';

const press = (key: string, mods: Partial<Record<'shift' | 'ctrl' | 'meta' | 'alt', boolean>> = {}) => ({
  key,
  shiftKey: !!mods.shift,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  altKey: !!mods.alt,
});

describe('Remote control keyboard (inputKeys.ts)', () => {
  it('sends Enter and Backspace as Android key codes on every device', () => {
    for (const android of [true, false]) {
      expect(deviceKey(press('Enter'), android)).to.equal(66);
      expect(deviceKey(press('Backspace'), android)).to.equal(67);
    }
  });

  it('sends arrows, Tab, Escape, forward delete and paging keys to an Android device', () => {
    const codes: Record<string, number> = {
      ArrowUp: 19,
      ArrowDown: 20,
      ArrowLeft: 21,
      ArrowRight: 22,
      Tab: 61,
      Escape: 111,
      Delete: 112,
      PageUp: 92,
      PageDown: 93,
      Home: 122,
      End: 123,
    };
    for (const [key, code] of Object.entries(codes)) {
      expect(deviceKey(press(key), true), key).to.equal(code);
      expect(deviceKey(press(key), false), key).to.equal(null);
    }
  });

  it('leaves Shift+Tab to the browser, so a keyboard user can leave the screen', () => {
    expect(deviceKey(press('Tab', { shift: true }), true)).to.equal(null);
  });

  it('leaves browser and system shortcuts alone', () => {
    for (const mod of ['ctrl', 'meta', 'alt'] as const) {
      expect(deviceKey(press('ArrowLeft', { [mod]: true }), true), mod).to.equal(null);
    }
  });

  it('is not a key for characters or keys with no meaning on the device', () => {
    expect(deviceKey(press('a'), true)).to.equal(null);
    expect(deviceKey(press('F5'), true)).to.equal(null);
    expect(deviceKey(press('Shift'), true)).to.equal(null);
  });
});
