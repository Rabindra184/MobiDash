/**
 * The live inspector's recorder (docs/adr/0042): the actions taken in the inspector, written for
 * an Appium client: Java (java-client), Python (Appium-Python-Client) or WebdriverIO. A step that
 * names an element goes through the locator the inspector used, which matched that element alone
 * when the step ran.
 */
import {
  findExpression,
  pythonFindExpression,
  wdioElementExpression,
  type CodeLanguage,
  type Locator,
} from './source';

export type RecordedStep =
  | { kind: 'tap' | 'clear' | 'readText'; locator: Locator }
  | { kind: 'type'; locator: Locator; text: string }
  | { kind: 'longPress'; at: { x: number; y: number }; ms: number }
  | { kind: 'swipe'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { kind: 'back' };

/** A string literal: JSON's quoting is valid Java, Python and JavaScript. */
const literal = (value: string) => JSON.stringify(value);
const point = (p: { x: number; y: number }) => `${Math.round(p.x)}, ${Math.round(p.y)}`;

type Gesture = 'longPress' | 'swipe';

interface Language {
  step(step: RecordedStep, n: number): string;
  helpers: Record<Gesture, string>;
  /** The comment above the helpers: what they import. */
  imports: string;
  /** The import a step that finds an element needs, where the language's own find needs one. */
  locatorImport?: string;
}

const JAVA: Language = {
  step(step, n) {
    switch (step.kind) {
      case 'tap':
        return `${findExpression(step.locator)}.click();`;
      case 'clear':
        return `${findExpression(step.locator)}.clear();`;
      case 'type':
        return `${findExpression(step.locator)}.sendKeys(${literal(step.text)});`;
      case 'readText':
        return `String text${n} = ${findExpression(step.locator)}.getText();`;
      case 'longPress':
        return `longPress(driver, ${point(step.at)}, Duration.ofMillis(${step.ms}));`;
      case 'swipe':
        return `swipe(driver, ${point(step.from)}, ${point(step.to)});`;
      case 'back':
        return 'driver.navigate().back();';
    }
  },
  imports:
    '// Gestures: import java.time.Duration, java.util.List, org.openqa.selenium.interactions.*',
  helpers: {
    longPress: `static void longPress(AppiumDriver driver, int x, int y, Duration hold) {
    PointerInput finger = new PointerInput(PointerInput.Kind.TOUCH, "finger1");
    Sequence press = new Sequence(finger, 0)
        .addAction(finger.createPointerMove(Duration.ZERO, PointerInput.Origin.viewport(), x, y))
        .addAction(finger.createPointerDown(PointerInput.MouseButton.LEFT.asArg()))
        .addAction(new Pause(finger, hold))
        .addAction(finger.createPointerUp(PointerInput.MouseButton.LEFT.asArg()));
    driver.perform(List.of(press));
}`,
    swipe: `static void swipe(AppiumDriver driver, int fromX, int fromY, int toX, int toY) {
    PointerInput finger = new PointerInput(PointerInput.Kind.TOUCH, "finger1");
    Sequence swipe = new Sequence(finger, 0)
        .addAction(finger.createPointerMove(Duration.ZERO, PointerInput.Origin.viewport(), fromX, fromY))
        .addAction(finger.createPointerDown(PointerInput.MouseButton.LEFT.asArg()))
        .addAction(finger.createPointerMove(Duration.ofMillis(250), PointerInput.Origin.viewport(), toX, toY))
        .addAction(finger.createPointerUp(PointerInput.MouseButton.LEFT.asArg()));
    driver.perform(List.of(swipe));
}`,
  },
};

const PYTHON: Language = {
  step(step, n) {
    switch (step.kind) {
      case 'tap':
        return `${pythonFindExpression(step.locator)}.click()`;
      case 'clear':
        return `${pythonFindExpression(step.locator)}.clear()`;
      case 'type':
        return `${pythonFindExpression(step.locator)}.send_keys(${literal(step.text)})`;
      case 'readText':
        return `text${n} = ${pythonFindExpression(step.locator)}.text`;
      case 'longPress':
        return `long_press(driver, ${point(step.at)}, ${step.ms})`;
      case 'swipe':
        return `swipe(driver, ${point(step.from)}, ${point(step.to)})`;
      case 'back':
        return 'driver.back()';
    }
  },
  locatorImport: 'from appium.webdriver.common.appiumby import AppiumBy',
  imports:
    '# Gestures: from selenium.webdriver.common.actions import interaction\n' +
    '# from selenium.webdriver.common.actions.action_builder import ActionBuilder\n' +
    '# from selenium.webdriver.common.actions.pointer_input import PointerInput\n' +
    '# from selenium.webdriver.common.action_chains import ActionChains',
  // Selenium's pause takes seconds; a move lasts the builder's duration, 250 ms by default.
  helpers: {
    longPress: `def long_press(driver, x, y, ms):
    actions = ActionChains(driver)
    actions.w3c_actions = ActionBuilder(driver, mouse=PointerInput(interaction.POINTER_TOUCH, "finger1"))
    actions.w3c_actions.pointer_action.move_to_location(x, y)
    actions.w3c_actions.pointer_action.pointer_down()
    actions.w3c_actions.pointer_action.pause(ms / 1000)
    actions.w3c_actions.pointer_action.release()
    actions.perform()`,
    swipe: `def swipe(driver, from_x, from_y, to_x, to_y):
    actions = ActionChains(driver)
    actions.w3c_actions = ActionBuilder(driver, mouse=PointerInput(interaction.POINTER_TOUCH, "finger1"))
    actions.w3c_actions.pointer_action.move_to_location(from_x, from_y)
    actions.w3c_actions.pointer_action.pointer_down()
    actions.w3c_actions.pointer_action.move_to_location(to_x, to_y)
    actions.w3c_actions.pointer_action.release()
    actions.perform()`,
  },
};

const WDIO: Language = {
  step(step, n) {
    switch (step.kind) {
      case 'tap':
        return `await ${wdioElementExpression(step.locator)}.click();`;
      case 'clear':
        return `await ${wdioElementExpression(step.locator)}.clearValue();`;
      case 'type':
        // addValue sends keys as the inspector did; setValue would clear the field first.
        return `await ${wdioElementExpression(step.locator)}.addValue(${literal(step.text)});`;
      case 'readText':
        return `const text${n} = await ${wdioElementExpression(step.locator)}.getText();`;
      case 'longPress':
        return `await longPress(driver, ${point(step.at)}, ${step.ms});`;
      case 'swipe':
        return `await swipe(driver, ${point(step.from)}, ${point(step.to)});`;
      case 'back':
        return 'await driver.back();';
    }
  },
  imports: '// Gestures: W3C pointer actions (WebdriverIO 8 or later)',
  helpers: {
    longPress: `async function longPress(driver, x, y, ms) {
  await driver
    .action('pointer', { parameters: { pointerType: 'touch' } })
    .move({ duration: 0, x, y })
    .down({ button: 0 })
    .pause(ms)
    .up({ button: 0 })
    .perform();
}`,
    swipe: `async function swipe(driver, fromX, fromY, toX, toY) {
  await driver
    .action('pointer', { parameters: { pointerType: 'touch' } })
    .move({ duration: 0, x: fromX, y: fromY })
    .down({ button: 0 })
    .move({ duration: 250, x: toX, y: toY })
    .up({ button: 0 })
    .perform();
}`,
  },
};

const LANGUAGES: Record<CodeLanguage, Language> = {
  java: JAVA,
  python: PYTHON,
  javascript: WDIO,
};

/** One step as Java statements. `n` numbers the variables a step declares. */
export function javaStep(step: RecordedStep, n: number): string {
  return JAVA.step(step, n);
}

/**
 * The recorded steps in `language`: the statements in order, then the gesture helpers they call,
 * once each. Coordinates are in the driver's units (points on iOS), as Appium takes them. A swipe
 * moves as soon as the finger is down: holding first presses what is under it.
 */
export function codeFor(steps: RecordedStep[], language: CodeLanguage): string {
  if (steps.length === 0) return '';
  const lang = LANGUAGES[language];
  let reads = 0;
  const lines = steps.map((s) => lang.step(s, s.kind === 'readText' ? ++reads : 0));
  const used = (['longPress', 'swipe'] as const).filter((k) => steps.some((s) => s.kind === k));
  const helpers = used.map((k) => lang.helpers[k]);
  const finds = steps.some((s) => 'locator' in s);
  const head = finds && lang.locatorImport ? [lang.locatorImport, ''] : [];
  return [...head, ...lines, ...(helpers.length ? ['', lang.imports, ...helpers] : [])].join('\n');
}

export const javaFor = (steps: RecordedStep[]) => codeFor(steps, 'java');
export const pythonFor = (steps: RecordedStep[]) => codeFor(steps, 'python');
export const wdioFor = (steps: RecordedStep[]) => codeFor(steps, 'javascript');
