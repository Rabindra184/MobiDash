import { expect } from 'chai';
import {
  codeFor,
  javaFor,
  pythonFor,
  wdioFor,
  type RecordedStep,
} from '../../web/src/inspector/recorder';
import { codeLanguageOf, javaFor as javaForLocator } from '../../web/src/inspector/source';

const docs = { strategy: 'accessibility id', selector: 'Docs', label: 'Accessibility id' };
const field = { strategy: 'id', selector: 'com.example:id/search', label: 'Id' };

describe('Live inspector: the recorder writes Java (ADR-0042)', () => {
  it('writes element steps through the locator each used, in order', () => {
    expect(
      javaFor([
        { kind: 'tap', locator: docs },
        { kind: 'type', locator: field, text: 'tacos "al pastor"' },
        { kind: 'clear', locator: field },
        { kind: 'readText', locator: docs },
        { kind: 'readText', locator: field },
        { kind: 'back' },
      ]).split('\n'),
    ).to.deep.equal([
      'driver.findElement(AppiumBy.accessibilityId("Docs")).click();',
      'driver.findElement(AppiumBy.id("com.example:id/search")).sendKeys("tacos \\"al pastor\\"");',
      'driver.findElement(AppiumBy.id("com.example:id/search")).clear();',
      'String text1 = driver.findElement(AppiumBy.accessibilityId("Docs")).getText();',
      'String text2 = driver.findElement(AppiumBy.id("com.example:id/search")).getText();',
      'driver.navigate().back();',
    ]);
  });

  it('adds each gesture helper once, only when a step calls it', () => {
    const code = javaFor([
      { kind: 'swipe', from: { x: 169.5, y: 139.5 }, to: { x: 37.5, y: 139.5 } },
      { kind: 'swipe', from: { x: 37, y: 139 }, to: { x: 169, y: 139 } },
    ]);
    expect(code.split('\n').slice(0, 2)).to.deep.equal([
      'swipe(driver, 170, 140, 38, 140);',
      'swipe(driver, 37, 139, 169, 139);',
    ]);
    expect(code.match(/static void swipe/g)).to.have.length(1);
    expect(code).to.not.contain('static void longPress');
    expect(javaFor([{ kind: 'longPress', at: { x: 10, y: 20 }, ms: 1000 }])).to.contain(
      'longPress(driver, 10, 20, Duration.ofMillis(1000));',
    );
    expect(javaFor([])).to.equal('');
  });

  it('still writes a single locator as a find statement', () => {
    expect(
      javaForLocator({ strategy: '-ios predicate string', selector: 'name == "Docs"', label: '' }),
    ).to.equal('driver.findElement(AppiumBy.iOSNsPredicateString("name == \\"Docs\\""));');
  });
});

describe('Live inspector: the recorder writes Python and WebdriverIO too', () => {
  const steps: RecordedStep[] = [
    { kind: 'tap', locator: docs },
    { kind: 'type', locator: field, text: 'tacos "al pastor"' },
    { kind: 'clear', locator: field },
    { kind: 'readText', locator: docs },
    { kind: 'back' },
  ];

  it('writes element steps for the Appium Python client, with the import they need', () => {
    expect(pythonFor(steps).split('\n')).to.deep.equal([
      'from appium.webdriver.common.appiumby import AppiumBy',
      '',
      'driver.find_element(AppiumBy.ACCESSIBILITY_ID, "Docs").click()',
      'driver.find_element(AppiumBy.ID, "com.example:id/search").send_keys("tacos \\"al pastor\\"")',
      'driver.find_element(AppiumBy.ID, "com.example:id/search").clear()',
      'text1 = driver.find_element(AppiumBy.ACCESSIBILITY_ID, "Docs").text',
      'driver.back()',
    ]);
  });

  it('writes element steps for WebdriverIO, sending keys without clearing first', () => {
    expect(wdioFor(steps).split('\n')).to.deep.equal([
      'await driver.$("~Docs").click();',
      'await driver.$("id=com.example:id/search").addValue("tacos \\"al pastor\\"");',
      'await driver.$("id=com.example:id/search").clearValue();',
      'const text1 = await driver.$("~Docs").getText();',
      'await driver.back();',
    ]);
  });

  it('goes through the protocol find in WebdriverIO for a strategy with no selector prefix', () => {
    const byClass = { strategy: 'class name', selector: 'android.widget.Button', label: '' };
    expect(wdioFor([{ kind: 'tap', locator: byClass }])).to.equal(
      'await driver.$(await driver.findElement("class name", "android.widget.Button")).click();',
    );
    expect(pythonFor([{ kind: 'tap', locator: byClass }])).to.equal(
      'from appium.webdriver.common.appiumby import AppiumBy\n\n' +
        'driver.find_element(AppiumBy.CLASS_NAME, "android.widget.Button").click()',
    );
  });

  it('writes swipes and long presses through one helper each, moving at once', () => {
    const gestures: RecordedStep[] = [
      { kind: 'swipe', from: { x: 169.5, y: 139.5 }, to: { x: 37.5, y: 139.5 } },
      { kind: 'longPress', at: { x: 10, y: 20 }, ms: 1000 },
      { kind: 'swipe', from: { x: 37, y: 139 }, to: { x: 169, y: 139 } },
    ];
    const py = pythonFor(gestures);
    expect(py.split('\n').slice(0, 3)).to.deep.equal([
      'swipe(driver, 170, 140, 38, 140)',
      'long_press(driver, 10, 20, 1000)',
      'swipe(driver, 37, 139, 169, 139)',
    ]);
    expect(py.match(/^def swipe/gm)).to.have.length(1);
    expect(py.match(/^def long_press/gm)).to.have.length(1);
    // Selenium's pause takes seconds.
    expect(py).to.contain('pointer_action.pause(ms / 1000)');
    expect(py.slice(py.indexOf('def swipe'))).to.not.contain('pause');

    const js = wdioFor(gestures);
    expect(js.split('\n').slice(0, 3)).to.deep.equal([
      'await swipe(driver, 170, 140, 38, 140);',
      'await longPress(driver, 10, 20, 1000);',
      'await swipe(driver, 37, 139, 169, 139);',
    ]);
    expect(js.match(/^async function swipe/gm)).to.have.length(1);
    expect(js.match(/^async function longPress/gm)).to.have.length(1);
    expect(js.slice(js.indexOf('async function swipe'))).to.not.contain('.pause(');
    expect(wdioFor([{ kind: 'back' }])).to.not.contain('function');
  });

  it('switches language through codeFor, Java for an unknown stored choice', () => {
    const one: RecordedStep[] = [{ kind: 'tap', locator: docs }];
    expect(codeFor(one, 'java')).to.equal(javaFor(one));
    expect(codeFor(one, 'python')).to.equal(pythonFor(one));
    expect(codeFor(one, 'javascript')).to.equal(wdioFor(one));
    expect(codeLanguageOf('python')).to.equal('python');
    expect(codeLanguageOf('javascript')).to.equal('javascript');
    expect(codeLanguageOf('ruby')).to.equal('java');
    expect(codeLanguageOf(null)).to.equal('java');
    expect(codeFor([], 'python')).to.equal('');
  });
});
