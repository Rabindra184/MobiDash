import { expect } from 'chai';
import {
  absoluteXpath,
  flatten,
  javaFor,
  locatorCode,
  nodeAt,
  parseSource,
  suggestLocators,
  toScreen,
  xpathLiteral,
  type XmlParser,
} from '../../web/src/inspector/source';

const { DOMParser } = require('@xmldom/xmldom') as { DOMParser: new () => XmlParser };
const parser = new DOMParser();

const ANDROID = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node class="android.widget.TextView" text="Wi-Fi" resource-id="android:id/title" bounds="[48,300][400,360]"/>
    <node class="android.widget.Switch" content-desc="Wi-Fi switch" bounds="[900,300][1032,360]"/>
    <node class="android.widget.TextView" text="Bluetooth" bounds="[48,420][400,480]"/>
  </node>
</hierarchy>`;

const IOS = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Food Truck" x="0" y="0" width="440" height="956">
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="BackButton" label="Back" x="8" y="60" width="44" height="44" visible="true"/>
    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Don't panic" x="20" y="200" width="200" height="30" visible="true"/>
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="Hidden" x="8" y="60" width="10" height="10" visible="false"/>
  </XCUIElementTypeApplication>
</AppiumAUT>`;

describe('Live inspector: page source, picking and locators (ADR-0042)', () => {
  it("reads uiautomator2's source into a tree with rects in pixels", () => {
    const root = parseSource(ANDROID, parser)!;
    const nodes = flatten(root);
    expect(nodes.map((n) => n.type)).to.deep.equal([
      'hierarchy',
      'android.widget.FrameLayout',
      'android.widget.TextView',
      'android.widget.Switch',
      'android.widget.TextView',
    ]);
    expect(nodes[3].rect).to.deep.equal({ x: 900, y: 300, width: 132, height: 60 });
    expect(nodes[4].index).to.equal(2);
    expect(parseSource('not xml at all <', parser)).to.equal(null);
  });

  it('picks the smallest visible element under the point, as Appium Inspector does', () => {
    const android = parseSource(ANDROID, parser)!;
    expect(nodeAt(android, 950, 330)?.attributes['content-desc']).to.equal('Wi-Fi switch');
    expect(nodeAt(android, 10, 2000)?.type).to.equal('android.widget.FrameLayout');
    const ios = parseSource(IOS, parser)!;
    // The hidden 10 by 10 button under the same point is skipped.
    expect(nodeAt(ios, 12, 64)?.attributes.name).to.equal('BackButton');
    expect(nodeAt(ios, 5000, 5000)).to.equal(null);
  });

  it('suggests the sturdiest locators first on Android, ending with the absolute path', () => {
    const nodes = flatten(parseSource(ANDROID, parser)!);
    expect(suggestLocators(nodes[2], 'android').map((l) => [l.strategy, l.selector])).to.deep.equal(
      [
        ['id', 'android:id/title'],
        ['-android uiautomator', 'new UiSelector().text("Wi-Fi")'],
        ['xpath', "//android.widget.TextView[@resource-id='android:id/title']"],
        ['xpath', '/hierarchy/android.widget.FrameLayout[1]/android.widget.TextView[1]'],
      ],
    );
    expect(suggestLocators(nodes[3], 'android')[0]).to.deep.include({
      strategy: 'accessibility id',
      selector: 'Wi-Fi switch',
    });
    expect(absoluteXpath(nodes[4])).to.equal(
      '/hierarchy/android.widget.FrameLayout[1]/android.widget.TextView[2]',
    );
  });

  it('suggests accessibility id, a predicate and XPath on iOS, quoting what needs it', () => {
    const nodes = flatten(parseSource(IOS, parser)!);
    const back = nodes.find((n) => n.attributes.name === 'BackButton')!;
    expect(suggestLocators(back, 'ios').map((l) => l.selector)).to.deep.equal([
      'BackButton',
      'type == "XCUIElementTypeButton" AND name == "BackButton"',
      "//XCUIElementTypeButton[@name='BackButton']",
      '/XCUIElementTypeApplication[1]/XCUIElementTypeButton[1]',
    ]);
    const text = nodes.find((n) => n.attributes.label === "Don't panic")!;
    expect(suggestLocators(text, 'ios')[1].selector).to.equal(
      '//XCUIElementTypeStaticText[@label="Don\'t panic"]',
    );
    expect(xpathLiteral(`a'b"c`)).to.equal(`concat('a', "'", 'b"c')`);
  });

  it("starts an iOS absolute path at the application, which WebDriverAgent's XPath sees", () => {
    const nodes = flatten(parseSource(IOS, parser)!);
    const back = nodes.find((n) => n.attributes.name === 'BackButton')!;
    expect(absoluteXpath(back)).to.equal('/XCUIElementTypeApplication[1]/XCUIElementTypeButton[1]');
  });

  it('picks the named icon rather than the anonymous wrapper inside it', () => {
    const icon = parseSource(
      `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" x="0" y="0" width="440" height="956">
        <XCUIElementTypeIcon type="XCUIElementTypeIcon" name="Mail" x="30" y="415" width="78" height="78" visible="true">
          <XCUIElementTypeOther type="XCUIElementTypeOther" x="35" y="420" width="68" height="68" visible="true"/>
        </XCUIElementTypeIcon>
      </XCUIElementTypeApplication></AppiumAUT>`,
      parser,
    )!;
    expect(nodeAt(icon, 60, 450)?.attributes.name).to.equal('Mail');
  });

  it('writes a locator as Java and maps a rect onto the screen as shown', () => {
    expect(javaFor({ strategy: 'accessibility id', selector: 'Back "x"', label: '' })).to.equal(
      'driver.findElement(AppiumBy.accessibilityId("Back \\"x\\""));',
    );
    expect(
      toScreen(
        { x: 44, y: 96, width: 88, height: 48 },
        { width: 440, height: 956 },
        { width: 220, height: 478 },
      ),
    ).to.deep.equal({ x: 22, y: 48, width: 44, height: 24 });
  });

  describe('locatorCode', () => {
    const at = (strategy: string, selector: string) => ({ strategy, selector, label: selector });

    it('writes a find in each client with its own constant for the strategy', () => {
      const l = at('accessibility id', 'Log in');
      expect(locatorCode(l, 'java')).to.equal(
        'driver.findElement(AppiumBy.accessibilityId("Log in"));',
      );
      expect(locatorCode(l, 'python')).to.equal(
        'driver.find_element(AppiumBy.ACCESSIBILITY_ID, "Log in")',
      );
      expect(locatorCode(l, 'javascript')).to.equal('await driver.$("~Log in");');
      expect(locatorCode(at('xpath', '//a'), 'javascript')).to.equal('await driver.$("//a");');
      expect(locatorCode(at('class name', 'Button'), 'javascript')).to.equal(
        'await driver.findElement("class name", "Button"); // a reference, not an element',
      );
    });

    it('keeps class name and name instead of turning them into an XPath', () => {
      expect(locatorCode(at('class name', 'android.widget.Button'), 'java')).to.equal(
        'driver.findElement(AppiumBy.className("android.widget.Button"));',
      );
      expect(locatorCode(at('name', 'Done'), 'python')).to.equal(
        'driver.find_element(AppiumBy.NAME, "Done")',
      );
    });

    it('escapes quotes in the selector', () => {
      expect(locatorCode(at('xpath', '//*[@text="Hi"]'), 'java')).to.equal(
        'driver.findElement(AppiumBy.xpath("//*[@text=\\"Hi\\"]"));',
      );
    });

    it('names an unknown strategy rather than writing Java that would not compile', () => {
      expect(locatorCode(at('-custom:ai-text', 'Pay'), 'java')).to.match(/^\/\/ java-client has no By/);
      expect(locatorCode(at('-custom:ai-text', 'Pay'), 'python')).to.equal(
        'driver.find_element("-custom:ai-text", "Pay")',
      );
    });
  });
});
