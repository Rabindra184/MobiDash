import { strict as assert } from 'node:assert';
import {
  checkedAction,
  isBlindAt,
  parseActionEffect,
  pointsOf,
  sentTextOf,
  signatureOf,
  typedCheck,
} from '../../src/automation/actionEffect';
import { parseSource } from '../../src/healing/locatorMatch';

const android = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">${inner}</hierarchy>`;

const screenA = android(
  '<android.widget.FrameLayout resource-id="root" bounds="[0,0][1000,2000]" enabled="true">' +
    '<android.widget.Button resource-id="go" text="Go" checked="false" enabled="true" bounds="[100,100][300,200]"/>' +
    '</android.widget.FrameLayout>',
);
// Same tree: attributes in another order, whitespace changed.
const screenAReordered = android(
  `
  <android.widget.FrameLayout   enabled="true" bounds="[0,0][1000,2000]"   resource-id="root">
    <android.widget.Button bounds="[100,100][300,200]" enabled="true" checked="false" text="Go"   resource-id="go" />
  </android.widget.FrameLayout>
`,
);

const ios = (clock: string) =>
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App" x="0" y="0" width="400" height="800">' +
  `<XCUIElementTypeStatusBar type="XCUIElementTypeStatusBar" x="0" y="0" width="400" height="40"><XCUIElementTypeStaticText name="${clock}" label="${clock}" value="${clock}" x="10" y="10" width="50" height="20"/></XCUIElementTypeStatusBar>` +
  '<XCUIElementTypeButton type="XCUIElementTypeButton" name="Go" label="Go" x="50" y="100" width="100" height="40" enabled="true" visible="true"/>' +
  '</XCUIElementTypeApplication>';

describe('actionEffect', () => {
  describe('parseActionEffect', () => {
    it('gives the defaults when the capability is absent', () => {
      assert.deepEqual(parseActionEffect(undefined), {
        props: { enabled: false, settleMs: 1000 },
      });
    });

    it('turns on with the default settle time for true', () => {
      assert.deepEqual(parseActionEffect(true), { props: { enabled: true, settleMs: 1000 } });
    });

    it('accepts false and an object with a settle time, zero included', () => {
      assert.deepEqual(parseActionEffect(false), { props: { enabled: false, settleMs: 1000 } });
      assert.deepEqual(parseActionEffect({ enabled: true, settleMs: 0 }), {
        props: { enabled: true, settleMs: 0 },
      });
      assert.deepEqual(parseActionEffect({ enabled: true, settleMs: 3000 }), {
        props: { enabled: true, settleMs: 3000 },
      });
    });

    it('reads null as absent, like autowait', () => {
      assert.deepEqual(parseActionEffect(null), { props: { enabled: false, settleMs: 1000 } });
    });

    it('refuses a wrong type or an out-of-range settle time', () => {
      for (const bad of [
        'true',
        7,
        [],
        { settleMs: 'x' },
        { enabled: true, settleMs: 3001 },
        { enabled: true, settleMs: -1 },
        { enabled: true, settleMs: 1.5 },
        { enabled: 'yes' },
      ]) {
        const r = parseActionEffect(bad);
        assert.ok('error' in r, JSON.stringify(bad));
      }
    });
  });

  describe('checkedAction', () => {
    it('names the five checked commands', () => {
      assert.deepEqual(checkedAction('POST', '/element/e1/click'), {
        kind: 'click',
        elementId: 'e1',
      });
      assert.deepEqual(checkedAction('POST', '/element/e1/value'), {
        kind: 'type',
        elementId: 'e1',
      });
      assert.deepEqual(checkedAction('POST', '/element/e1/clear'), {
        kind: 'clear',
        elementId: 'e1',
      });
      assert.deepEqual(checkedAction('POST', '/actions'), { kind: 'actions', elementId: null });
      assert.deepEqual(checkedAction('POST', '/back'), { kind: 'back', elementId: null });
    });

    it('ignores everything else', () => {
      assert.equal(checkedAction('GET', '/source'), null);
      assert.equal(checkedAction('POST', '/url'), null);
      assert.equal(checkedAction('GET', '/element/e1/click'), null);
      assert.equal(checkedAction('POST', '/execute/sync'), null);
      assert.equal(checkedAction('POST', '/element/e1/click/extra'), null);
      assert.equal(checkedAction('DELETE', '/actions'), null);
    });
  });

  describe('signatureOf', () => {
    it('is the same for the same tree with attributes reordered and whitespace changed', () => {
      const a = signatureOf(screenA, 'android');
      assert.match(a ?? '', /^[0-9a-f]{64}$/);
      assert.equal(signatureOf(screenAReordered, 'android'), a);
    });

    it('ignores an iOS status bar clock', () => {
      assert.equal(signatureOf(ios('9:41'), 'ios'), signatureOf(ios('9:42'), 'ios'));
    });

    it('changes with an iOS label outside the status bar', () => {
      const base = signatureOf(ios('9:41'), 'ios');
      assert.notEqual(signatureOf(ios('9:41').replace('label="Go"', 'label="Stop"'), 'ios'), base);
    });

    it('changes with text, checked or bounds', () => {
      const base = signatureOf(screenA, 'android');
      assert.notEqual(signatureOf(screenA.replace('text="Go"', 'text="Stop"'), 'android'), base);
      assert.notEqual(
        signatureOf(screenA.replace('checked="false"', 'checked="true"'), 'android'),
        base,
      );
      assert.notEqual(
        signatureOf(screenA.replace('[100,100][300,200]', '[100,110][300,210]'), 'android'),
        base,
      );
    });

    it('is null for a source that is not a page', () => {
      for (const bad of ['', '<html', 'not xml']) {
        assert.equal(signatureOf(bad, 'android'), null, JSON.stringify(bad));
      }
    });

    it('is null for a truncated dump, so a cut-off read never reads as no effect', () => {
      const cut = screenA.slice(0, screenA.indexOf('<android.widget.Button') + 20);
      assert.equal(signatureOf(cut, 'android'), null);
      const cutAtBoundary = screenA.slice(0, screenA.indexOf('</android.widget.FrameLayout>'));
      assert.equal(signatureOf(cutAtBoundary, 'android'), null);
    });
  });

  describe('isBlindAt', () => {
    const nodes = (xml: string) => parseSource(xml)!;

    it('is blind where a full-screen childless view is all there is (a canvas dumps like this)', () => {
      const tree = nodes(
        android('<android.view.View bounds="[0,0][1000,2000]" class="android.view.View"/>'),
      );
      assert.equal(isBlindAt(tree, { x: 500, y: 1000 }), true);
    });

    it('is not blind at a small button', () => {
      const tree = nodes(screenA);
      assert.equal(isBlindAt(tree, { x: 200, y: 150 }), false);
    });

    it('treats a large childless image as blind, erring toward unknown', () => {
      const tree = nodes(
        android(
          '<android.widget.FrameLayout bounds="[0,0][1000,2000]">' +
            '<android.widget.ImageView bounds="[0,0][1000,1000]"/>' +
            '</android.widget.FrameLayout>',
        ),
      );
      assert.equal(isBlindAt(tree, { x: 500, y: 500 }), true);
    });

    it('is blind for a point outside every node', () => {
      const tree = nodes(screenA);
      assert.equal(isBlindAt(tree, { x: 5000, y: 5000 }), true);
      assert.equal(isBlindAt(tree, { x: -1, y: 10 }), true);
    });

    it('is blind when no node has a rectangle', () => {
      assert.equal(isBlindAt(nodes(android('<node class="x"/>')), { x: 1, y: 1 }), true);
    });
  });

  describe('pointsOf', () => {
    it('returns the viewport pointer-down points', () => {
      const body = JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: 120, y: 340 },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 50 },
              { type: 'pointerUp', button: 0 },
              { type: 'pointerMove', duration: 0, x: 10, y: 20, origin: 'viewport' },
              { type: 'pointerDown', button: 0 },
            ],
          },
        ],
      });
      assert.deepEqual(pointsOf(body), {
        points: [
          { x: 120, y: 340 },
          { x: 10, y: 20 },
        ],
        unresolved: false,
      });
    });

    it('cannot resolve a pointer-relative or element origin', () => {
      const withOrigin = (origin: unknown) =>
        JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'p',
              actions: [
                { type: 'pointerMove', x: 1, y: 2, origin },
                { type: 'pointerDown', button: 0 },
              ],
            },
          ],
        });
      assert.equal(pointsOf(withOrigin('pointer')).unresolved, true);
      assert.equal(
        pointsOf(withOrigin({ 'element-6066-11e4-a52e-4f735466cecf': 'e1' })).unresolved,
        true,
      );
    });

    it('has no points for a keys-only body', () => {
      const body = JSON.stringify({
        actions: [
          {
            type: 'key',
            id: 'k',
            actions: [
              { type: 'keyDown', value: 'a' },
              { type: 'keyUp', value: 'a' },
            ],
          },
        ],
      });
      assert.deepEqual(pointsOf(body), { points: [], unresolved: false });
    });

    it('cannot resolve a body it cannot read', () => {
      assert.equal(pointsOf('{nope').unresolved, true);
      assert.deepEqual(pointsOf(undefined), { points: [], unresolved: false });
    });
  });

  describe('sentTextOf', () => {
    it('reads W3C text and JSON wire value arrays', () => {
      assert.equal(sentTextOf(JSON.stringify({ text: 'abc' })), 'abc');
      assert.equal(sentTextOf(JSON.stringify({ value: ['a', 'bc'] })), 'abc');
    });

    it('is null when there is nothing readable', () => {
      assert.equal(sentTextOf(undefined), null);
      assert.equal(sentTextOf('{nope'), null);
      assert.equal(sentTextOf(JSON.stringify({ other: 1 })), null);
    });
  });

  describe('typedCheck', () => {
    const plain = parseSource(android('<android.widget.EditText bounds="[0,0][10,10]"/>'))![1];

    it('matches when the field contains the sent text', () => {
      assert.equal(typedCheck('abc', 'xabcx', plain, 'android'), 'matched');
    });

    it('matches a field that only reformats case, spaces or punctuation', () => {
      assert.equal(typedCheck('5551234567', '(555) 123-4567', plain, 'android'), 'matched');
      assert.equal(typedCheck('Hello', 'HELLO', plain, 'android'), 'matched');
      assert.equal(typedCheck('5551234567', '(555) 123-4568', plain, 'android'), 'mismatch');
      assert.equal(typedCheck('--', 'abc', plain, 'android'), 'mismatch');
    });

    it('reports a mismatch when the field is readable and lacks it', () => {
      assert.equal(typedCheck('abc', 'abd', plain, 'android'), 'mismatch');
    });

    it('cannot read after a special key such as Enter', () => {
      assert.equal(typedCheck('a\uE007', 'a', plain, 'android'), 'unreadable');
    });

    it('cannot read when the field read failed', () => {
      assert.equal(typedCheck('abc', null, plain, 'android'), 'unreadable');
    });

    it('cannot read a password field on either platform', () => {
      const pw = parseSource(
        android('<android.widget.EditText password="true" bounds="[0,0][10,10]"/>'),
      )![1];
      assert.equal(typedCheck('abc', 'abc', pw, 'android'), 'unreadable');
      const secure = parseSource(
        '<XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" x="0" y="0" width="1" height="1"/>',
      )![0];
      assert.equal(typedCheck('abc', '•••', secure, 'ios'), 'unreadable');
    });

    it('handles multibyte text and an empty send', () => {
      assert.equal(typedCheck('héllo 👍', 'héllo 👍', plain, 'android'), 'matched');
      assert.equal(typedCheck('', 'anything', plain, 'android'), 'matched');
    });

    it('still checks text when the field node is unknown', () => {
      assert.equal(typedCheck('abc', 'abc', null, 'ios'), 'matched');
    });
  });
});
