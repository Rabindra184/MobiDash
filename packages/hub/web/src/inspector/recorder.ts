/**
 * The live inspector's recorder (docs/adr/0042): the actions taken in the inspector, written as
 * Java for the Appium client. A step that names an element goes through the locator the
 * inspector used, which matched that element alone when the step ran.
 */
import { findExpression, type Locator } from './source';

export type RecordedStep =
  | { kind: 'tap' | 'clear' | 'readText'; locator: Locator }
  | { kind: 'type'; locator: Locator; text: string }
  | { kind: 'longPress'; at: { x: number; y: number }; ms: number }
  | { kind: 'swipe'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { kind: 'back' };

const javaString = (value: string) => JSON.stringify(value);
const point = (p: { x: number; y: number }) => `${Math.round(p.x)}, ${Math.round(p.y)}`;

/** One step as Java statements. `n` numbers the variables a step declares. */
export function javaStep(step: RecordedStep, n: number): string {
  switch (step.kind) {
    case 'tap':
      return `${findExpression(step.locator)}.click();`;
    case 'clear':
      return `${findExpression(step.locator)}.clear();`;
    case 'type':
      return `${findExpression(step.locator)}.sendKeys(${javaString(step.text)});`;
    case 'readText':
      return `String text${n} = ${findExpression(step.locator)}.getText();`;
    case 'longPress':
      return `longPress(driver, ${point(step.at)}, Duration.ofMillis(${step.ms}));`;
    case 'swipe':
      return `swipe(driver, ${point(step.from)}, ${point(step.to)});`;
    case 'back':
      return 'driver.navigate().back();';
  }
}

const HELPERS = {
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
};

/**
 * The recorded steps as Java: the statements in order, then the gesture helpers they call, once
 * each. Coordinates are in the driver's units (points on iOS), as Appium takes them.
 */
export function javaFor(steps: RecordedStep[]): string {
  if (steps.length === 0) return '';
  let reads = 0;
  const lines = steps.map((s) => javaStep(s, s.kind === 'readText' ? ++reads : 0));
  const used = (['longPress', 'swipe'] as const).filter((k) => steps.some((s) => s.kind === k));
  const helpers = used.map((k) => HELPERS[k]);
  return [
    ...lines,
    ...(helpers.length
      ? [
          '',
          '// Gestures: import java.time.Duration, java.util.List, org.openqa.selenium.interactions.*',
          ...helpers,
        ]
      : []),
  ].join('\n');
}
