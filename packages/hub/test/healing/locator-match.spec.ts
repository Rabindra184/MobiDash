import { expect } from 'chai';
import {
  absolutePath,
  candidateXpaths,
  fingerprintOf,
  nodeAt,
  parseSource,
  pickWinner,
  scoreNodes,
  similarity,
  xpathLiteral,
  type Fingerprint,
} from '../../src/healing/locatorMatch';
import { translatePluginCapabilities } from '../../src/automation/pluginCompat';
import {
  appIdOf,
  isNoSuchElement,
  locatorOf,
  selfHealingWanted,
  sessionTiers,
  startsInWeb,
} from '../../src/healing/SelfHealing';

const ANDROID = (button: string) => `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <android.widget.FrameLayout bounds="[0,0][1080,2220]" resource-id="">
    <android.widget.TextView text="Welcome" resource-id="com.app:id/title" bounds="[40,100][1040,180]"/>
    <android.widget.EditText text="alice@example.com" resource-id="com.app:id/email" bounds="[40,300][1040,400]"/>
    ${button}
    <android.widget.Button text="Help" resource-id="com.app:id/help" bounds="[40,900][1040,1000]"/>
  </android.widget.FrameLayout>
</hierarchy>`;

const LOGIN = `<android.widget.Button text="Sign in" resource-id="com.app:id/login" content-desc="Sign in" bounds="[40,500][1040,600]"/>`;

describe('Self-healing: matching a page source', () => {
  it('reads Android bounds and iOS rects, and counts XPath positions per tag', () => {
    const nodes = parseSource(ANDROID(LOGIN))!;
    const login = nodes.find((n) => n.attrs['resource-id'] === 'com.app:id/login')!;
    expect(login.rect).to.deep.equal({ x: 40, y: 500, width: 1000, height: 100 });
    expect(absolutePath(login)).to.equal(
      '/hierarchy[1]/android.widget.FrameLayout[1]/android.widget.Button[1]',
    );
    const help = nodes.find((n) => n.attrs.text === 'Help')!;
    expect(help.index).to.equal(2);
    const ios = parseSource(
      '<AppiumAUT><XCUIElementTypeApplication name="App" x="0" y="0" width="390" height="844">' +
        '<XCUIElementTypeButton name="login" label="Log in" x="20" y="400" width="350" height="44"/>' +
        '</XCUIElementTypeApplication></AppiumAUT>',
    )!;
    expect(ios[2].rect).to.deep.equal({ x: 20, y: 400, width: 350, height: 44 });
    expect(parseSource('not xml')).to.equal(null);
  });

  it('never learns the text of a field people type into, nor an element nothing identifies', () => {
    const nodes = parseSource(ANDROID(LOGIN))!;
    const email = nodes.find((n) => n.tag === 'android.widget.EditText')!;
    expect(fingerprintOf(email, 'android')!.attributes).to.deep.equal({
      'resource-id': 'com.app:id/email',
      x: 40,
      y: 300,
      width: 1000,
      height: 100,
    });
    const frame = nodes.find((n) => n.tag === 'android.widget.FrameLayout')!;
    expect(fingerprintOf(frame, 'android')).to.equal(null);
  });

  it("learns an Android label's text, and never an iOS text view's", () => {
    const label = parseSource(ANDROID(LOGIN))!.find((n) => n.tag === 'android.widget.TextView')!;
    expect(fingerprintOf(label, 'android')!.attributes).to.include({ text: 'Welcome' });
    const ios = parseSource(
      '<AppiumAUT><XCUIElementTypeTextView name="notes" label="Notes" x="0" y="0" width="10" height="10"/>' +
        '<XCUIElementTypeStaticText name="title" label="Hello" x="0" y="20" width="10" height="10"/></AppiumAUT>',
    )!;
    // iOS keeps no text attribute; name and label are accessibility names, learnt for both.
    expect(fingerprintOf(ios[1], 'ios')!.attributes).to.include({ name: 'notes' });
    expect(fingerprintOf(ios[2], 'ios')!.attributes).to.include({ label: 'Hello' });
    const field = parseSource(
      ANDROID(
        '<android.widget.MultiAutoCompleteTextView text="typed" resource-id="com.app:id/to" bounds="[0,0][9,9]"/>',
      ),
    )!.find((n) => n.attrs['resource-id'] === 'com.app:id/to')!;
    expect(fingerprintOf(field, 'android')!.attributes).to.not.have.property('text');
  });

  it('heals a renamed id to the same button, and writes an XPath only it matches', () => {
    const before = parseSource(ANDROID(LOGIN))!;
    const fp = fingerprintOf(
      before.find((n) => n.attrs['resource-id'] === 'com.app:id/login')!,
      'android',
    )!;
    // The release renamed the id; text, description, type and place are the same.
    const after = parseSource(
      ANDROID(
        `<android.widget.Button text="Sign in" resource-id="com.app:id/sign_in" content-desc="Sign in" bounds="[40,500][1040,600]"/>`,
      ),
    )!;
    const winner = pickWinner(scoreNodes(after, fp, 'android'))!;
    expect(winner.node.attrs['resource-id']).to.equal('com.app:id/sign_in');
    expect(winner.score).to.be.greaterThan(0.6);
    const xpaths = candidateXpaths(winner.node, after, 'android');
    expect(xpaths[0]).to.equal('//android.widget.Button[@resource-id="com.app:id/sign_in"]');
    expect(xpaths.at(-1)).to.equal(absolutePath(winner.node));
  });

  it('does not heal on type and position alone', () => {
    const fp: Fingerprint = {
      nodeName: 'android.widget.Button',
      attributes: {
        'resource-id': 'com.app:id/login',
        text: 'Sign in',
        x: 40,
        y: 500,
        width: 1000,
        height: 100,
      },
    };
    // Same type at the same place, nothing in common otherwise (a loading screen's button).
    const page = parseSource(
      ANDROID(
        `<android.widget.Button text="Cancel" resource-id="com.app:id/cancel" bounds="[40,500][1040,600]"/>`,
      ),
    )!;
    expect(pickWinner(scoreNodes(page, fp, 'android'))).to.equal(null);
  });

  it('does not heal when two elements fit equally well', () => {
    const fp: Fingerprint = { nodeName: 'android.widget.Button', attributes: { text: 'Buy' } };
    const page = parseSource(
      ANDROID(
        '<android.widget.Button text="Buy" bounds="[0,0][10,10]"/><android.widget.Button text="Buy" bounds="[0,20][10,30]"/>',
      ),
    )!;
    expect(pickWinner(scoreNodes(page, fp, 'android'))).to.equal(null);
  });

  it('escapes any value into an XPath literal', () => {
    expect(xpathLiteral('plain')).to.equal('"plain"');
    expect(xpathLiteral('say "hi"')).to.equal(`'say "hi"'`);
    expect(xpathLiteral(`it's "x"`)).to.equal(`concat("it's ", '"', "x", '"', "")`);
    const page = parseSource(
      ANDROID(`<android.widget.Button text="it's &quot;ok&quot;" bounds="[0,0][10,10]"/>`),
    )!;
    const node = page.find((n) => n.attrs.text === `it's "ok"`)!;
    expect(candidateXpaths(node, page, 'android')[0]).to.equal(
      `//android.widget.Button[@text=concat("it's ", '"', "ok", '"', "")]`,
    );
  });

  it('finds the node of a found element by its rect, and gives up on nested twins', () => {
    const nodes = parseSource(ANDROID(LOGIN))!;
    expect(nodeAt(nodes, { x: 40, y: 500, width: 1000, height: 100 })!.attrs.text).to.equal(
      'Sign in',
    );
    const twins = parseSource(
      '<hierarchy><android.view.ViewGroup bounds="[0,0][10,10]"><android.view.ViewGroup bounds="[0,0][10,10]"/></android.view.ViewGroup></hierarchy>',
    )!;
    expect(nodeAt(twins, { x: 0, y: 0, width: 10, height: 10 })).to.equal(null);
  });

  it('compares text like the plugin: Dice similarity, containment at least 0.7', () => {
    expect(similarity('Sign in', 'sign in')).to.equal(1);
    expect(similarity('Sign in', 'Sign in now')).to.be.at.least(0.7);
    expect(similarity('', 'x')).to.equal(0);
  });
});

describe('Self-healing: requests and capabilities', () => {
  it('reads a root find, a "no such element" and the app', () => {
    expect(locatorOf('{"using":"id","value":"login"}')).to.deep.equal({
      appId: '',
      strategy: 'id',
      selector: 'login',
    });
    expect(locatorOf('{"using":"id"}')).to.equal(null);
    expect(isNoSuchElement(404, '{"value":{"error":"no such element"}}')).to.equal(true);
    expect(isNoSuchElement(404, '{"value":{"error":"stale element reference"}}')).to.equal(false);
    expect(appIdOf({ appPackage: 'com.app' }, { 'appium:bundleId': 'x' })).to.equal('com.app');
    expect(appIdOf(null, { 'appium:bundleId': 'dev.x' })).to.equal('dev.x');
    expect(appIdOf(null, {})).to.equal('');
    expect(selfHealingWanted({ 'xenon:selfHealing': true })).to.equal(true);
    expect(selfHealingWanted({ 'xenon:selfHealing': 'false' })).to.equal(false);
    expect(selfHealingWanted({})).to.equal(undefined);
    expect(startsInWeb({ browserName: 'Chrome' })).to.equal(true);
    expect(startsInWeb({ 'appium:autoWebview': true })).to.equal(true);
    expect(startsInWeb({ 'appium:appPackage': 'com.app' })).to.equal(false);
  });

  it("maps the plugin's healingTiers as its coerceHealingTiersCap: unreadable is local only", () => {
    const tiers = (healingTiers: unknown) =>
      translatePluginCapabilities({ 'xe:options': { healingTiers } }).capabilities;
    expect(tiers([])).to.include({ 'xenon:selfHealing': false });
    expect(tiers([])['xenon:healingTiers']).to.deep.equal([]);
    // OCR alone is healing now (ADR-0047).
    expect(tiers([3])['xenon:selfHealing']).to.equal(true);
    expect(tiers([3, 4])['xenon:healingTiers']).to.deep.equal([3, 4]);
    expect(tiers([1, 2, 3, 4, 5])['xenon:healingTiers']).to.deep.equal([1, 2, 3, 4, 5]);
    // A list the plugin cannot read keeps the screen and the page on the Hub.
    for (const unreadable of ['all', '1,2', ['1', '2'], [4, 6], { tiers: [5] }]) {
      expect(tiers(unreadable)['xenon:healingTiers']).to.deep.equal([1, 2, 3]);
      expect(tiers(unreadable)['xenon:selfHealing']).to.equal(true);
    }
    // Options that are not an object cannot be read either.
    expect(
      translatePluginCapabilities({ 'xe:options': 'healingTiers=[5]' }).capabilities[
        'xenon:healingTiers'
      ],
    ).to.deep.equal([1, 2, 3]);
    // A client's own Xenon spelling is kept, and read the same way.
    const own = translatePluginCapabilities({
      'xenon:healingTiers': [2],
      'xe:options': { healingTiers: [5] },
    }).capabilities;
    expect(own['xenon:healingTiers']).to.deep.equal([2]);
    expect([...sessionTiers({ 'xenon:healingTiers': [4, 9] })]).to.deep.equal([1, 2, 3]);
    expect([...sessionTiers({})]).to.deep.equal([1, 2, 3, 4]);
    expect(selfHealingWanted({ 'xenon:healingTiers': [] })).to.equal(false);
    expect(selfHealingWanted({ 'xenon:healingTiers': [3] })).to.equal(true);
    expect(translatePluginCapabilities({}).capabilities).to.not.have.property('xenon:selfHealing');
  });
});
