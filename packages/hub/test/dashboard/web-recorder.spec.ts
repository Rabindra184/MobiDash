import { expect } from 'chai';
import { javaFor } from '../../web/src/inspector/recorder';
import { javaFor as javaForLocator } from '../../web/src/inspector/source';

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
