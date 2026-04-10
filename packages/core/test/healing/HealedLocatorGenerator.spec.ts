import { expect } from 'chai';
import { HealedLocatorGenerator } from '../../src/healing/HealedLocatorGenerator';

describe('HealedLocatorGenerator', () => {
  let generator: HealedLocatorGenerator;

  beforeEach(() => {
    generator = new HealedLocatorGenerator();
  });

  it('should return empty array for node without tag', () => {
    expect(generator.generate({})).to.deep.equal([]);
  });

  it('should generate locator from name attribute', () => {
    const node = {
      nodeName: 'XCUIElementTypeButton',
      attributes: [{ name: 'name', value: 'loginButton' }],
    };
    const result = generator.generate(node);
    expect(result).to.include("//XCUIElementTypeButton[@name='loginButton']");
    expect(result).to.include("//*[@name='loginButton']");
  });

  it('should generate locator from label attribute', () => {
    const node = {
      nodeName: 'XCUIElementTypeStaticText',
      attributes: [{ name: 'label', value: 'Welcome' }],
    };
    expect(generator.generate(node)).to.include("//XCUIElementTypeStaticText[@label='Welcome']");
  });

  it('should generate locator from content-desc attribute', () => {
    const node = {
      nodeName: 'android.widget.Button',
      attributes: [{ name: 'content-desc', value: 'Submit' }],
    };
    expect(generator.generate(node)).to.include("//*[contains(@content-desc, 'Submit')]");
  });

  it('should generate locator from resource-id attribute', () => {
    const node = {
      nodeName: 'android.widget.EditText',
      attributes: [{ name: 'resource-id', value: 'com.app:id/username' }],
    };
    expect(generator.generate(node)).to.include("//*[@resource-id='com.app:id/username']");
  });

  it('should generate parent-relative locator when parent has resource-id', () => {
    const parent = {
      nodeName: 'android.widget.LinearLayout',
      attributes: [{ name: 'resource-id', value: 'com.app:id/form' }],
    };
    const node = {
      nodeName: 'android.widget.Button',
      attributes: [],
      parentNode: parent,
    };
    expect(generator.generate(node)).to.include("//*[@resource-id='com.app:id/form']//android.widget.Button");
  });

  it('should generate absolute XPath as fallback', () => {
    const node = {
      nodeName: 'android.widget.Button',
      nodeType: 1,
      attributes: [],
      previousSibling: null,
      parentNode: null,
    };
    const result = generator.generate(node);
    const absoluteXpath = result[result.length - 1];
    expect(absoluteXpath).to.match(/^\//);
  });

  it('should return unique candidates only', () => {
    const node = {
      nodeName: 'XCUIElementTypeButton',
      attributes: [
        { name: 'name', value: 'go' },
        { name: 'accessibility-id', value: 'go' },
      ],
    };
    const result = generator.generate(node);
    expect(result.length).to.equal(new Set(result).size);
  });

  it('should handle ResilioTree node format with attrs object', () => {
    const node = {
      tag: 'android.widget.TextView',
      attrs: { 'resource-id': 'com.app:id/title', 'text': 'Hello' },
    };
    const result = generator.generate(node);
    expect(result).to.include("//*[@resource-id='com.app:id/title']");
    expect(result).to.include("//android.widget.TextView[@text='Hello']");
  });
});
