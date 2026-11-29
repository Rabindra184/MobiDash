import { expect } from 'chai';
import sharp from 'sharp';
import {
  SelfHealing,
  sameWords,
  type HealingSession,
  type HubRequest,
} from '../../src/healing/SelfHealing';
import {
  coerceHealingTiers,
  hintsFor,
  textInSelector,
  xpathIn,
  type LlmQuestion,
  type TierNumber,
} from '../../src/healing/healingTiers';
import { nodeForBox, parseSource, redactedSource } from '../../src/healing/locatorMatch';
import { VisionSession } from '../../src/vision/VisionCommands';
import type { OcrReader, OcrResult } from '../../src/vision/ocr';
import type { OcrWordBox } from '../../src/vision/ocrTextMatch';
import type { VisionAi } from '../../src/vision/visionAi';
import type { AiResolver, ResolvedAi } from '../../src/ai/AiSettingsService';

const W3C = 'element-6066-11e4-a52e-4f735466cecf';

async function png(width: number, height: number): Promise<string> {
  const buffer = await sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();
  return buffer.toString('base64');
}

const word = (text: string, x0: number, y0: number, x1: number, y1: number, confidence = 90) =>
  ({ text, x0, y0, x1, y1, confidence }) as OcrWordBox;

class FakeOcr implements OcrReader {
  reads = 0;
  words: OcrWordBox[];
  private readonly hang: boolean;
  constructor(words: OcrWordBox[], hang = false) {
    this.words = words;
    this.hang = hang;
  }
  async read(): Promise<OcrResult> {
    this.reads++;
    if (this.hang) await new Promise(() => undefined);
    return { text: this.words.map((w) => w.text).join(' '), words: this.words };
  }
}

const ANDROID_PAGE = `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2220]">
  <android.widget.TextView text="Welcome" resource-id="com.app:id/title" bounds="[40,100][1040,180]"/>
  <android.widget.EditText text="alice@example.com" password="false" resource-id="com.app:id/email" bounds="[40,300][1040,400]"/>
  <android.widget.EditText text="hunter2" password="true" resource-id="com.app:id/pin" bounds="[40,420][1040,480]"/>
  <android.widget.Button text="Sign in" resource-id="com.app:id/sign_in" value="secret-value" bounds="[40,500][1040,600]"/>
</android.widget.FrameLayout></hierarchy>`;

/** A Flutter-like screen: one big view with an id, nothing under it. */
const CANVAS_PAGE = `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2220]">
  <android.view.SurfaceView resource-id="com.game:id/canvas" bounds="[0,0][1080,2220]"/>
</android.widget.FrameLayout></hierarchy>`;

const IOS_PAGE = `<AppiumAUT><XCUIElementTypeApplication name="App" x="0" y="0" width="390" height="844">
  <XCUIElementTypeButton name="signIn" label="Sign in" x="20" y="400" width="350" height="50"/>
  <XCUIElementTypeSecureTextField name="pin" label="PIN" value="1234" x="20" y="300" width="350" height="40"/>
</XCUIElementTypeApplication></AppiumAUT>`;

interface Call {
  method: string;
  path: string;
  body?: any;
}

/** A fake Appium: the page, the screenshot, and what finds answer. */
function fakeAppium(opts: {
  source: string;
  screenshot: string | null;
  window?: { width: number; height: number };
  find?: (using: string, value: string) => string | null;
  findAll?: (value: string) => string[];
}) {
  const calls: Call[] = [];
  const request: HubRequest = async (method, path, body) => {
    calls.push({ method, path, body: body ? JSON.parse(body) : undefined });
    const answer = (status: number, value: unknown) => ({
      reply: { status, body: JSON.stringify({ value }) },
      requestId: calls.length,
    });
    if (path.endsWith('/source')) return answer(200, opts.source);
    if (path.endsWith('/screenshot')) {
      return opts.screenshot
        ? answer(200, opts.screenshot)
        : answer(500, { error: 'unknown error', message: 'no screen' });
    }
    if (path.endsWith('/window/rect')) {
      return opts.window ? answer(200, { x: 0, y: 0, ...opts.window }) : answer(500, {});
    }
    if (method === 'POST' && path.endsWith('/elements')) {
      const ids = opts.findAll?.(JSON.parse(body!).value) ?? [];
      return answer(
        200,
        ids.map((id) => ({ [W3C]: id })),
      );
    }
    if (method === 'POST' && path.endsWith('/element')) {
      const { using, value } = JSON.parse(body!);
      const id = opts.find?.(using, value) ?? null;
      return id
        ? answer(200, { [W3C]: id })
        : answer(404, { error: 'no such element', message: 'none' });
    }
    return answer(404, { error: 'unknown command', message: path });
  };
  return {
    request,
    calls,
    paths: () => calls.map((c) => `${c.method} ${c.path.replace(/^\/session\/[^/]+/, '')}`),
  };
}

const resolved = (over: Partial<ResolvedAi> = {}): ResolvedAi => ({
  target: { provider: 'anthropic', model: 'test-model', apiKey: 'k', allowPrivate: false },
  source: 'organisation',
  diagnosis: true,
  sendScreenshots: true,
  sendPageSource: false,
  ...over,
});
const resolverOf = (ai: ResolvedAi | null): AiResolver & { calls: number } => ({
  calls: 0,
  async resolve() {
    this.calls++;
    return ai ? { ai } : { off: 'no provider' };
  },
});

function fakeVision(point: { x: number; y: number } | null) {
  const asked: string[] = [];
  const ai: VisionAi = {
    model: 'test-model',
    provider: 'anthropic',
    async locate(_png, description) {
      asked.push(description);
      return point;
    },
    async describe() {
      return '';
    },
    async check() {
      return { result: true, reason: '' };
    },
  };
  return { ai, asked };
}

const store = (fp: any = null) =>
  ({
    fingerprint: async () => fp,
    saveFingerprint: async () => undefined,
    recordCleanFind: async () => undefined,
  }) as any;

function healingSession(
  engine: SelfHealing,
  over: { platform?: 'android' | 'ios'; tiers?: TierNumber[]; aiWithheld?: boolean } = {},
): HealingSession {
  const platform = over.platform ?? 'android';
  return engine.session({
    orgId: 'org',
    sessionId: 'sess',
    appiumId: 'a1',
    platform,
    appId: 'com.app',
    deviceUdid: 'udid',
    enabled: true,
    ...(over.tiers ? { tiers: new Set(over.tiers) } : {}),
    aiWithheld: over.aiWithheld ?? false,
    vision: new VisionSession('org', 'sess', 'a1', platform, over.aiWithheld ?? false),
  });
}

const signIn = { appId: '', strategy: 'xpath', selector: '//*[@text="Sign in"]' };

describe('Healing tiers after Fuzzy XML (ADR-0047)', () => {
  describe('what a session asks for', () => {
    it("reads the tier list as the plugin's coerceHealingTiersCap", () => {
      expect(coerceHealingTiers(undefined)).to.equal(undefined);
      expect(coerceHealingTiers(null)).to.equal(undefined);
      expect(coerceHealingTiers([])).to.deep.equal([]);
      expect(coerceHealingTiers([5, 3, 5])).to.deep.equal([5, 3]);
      expect(coerceHealingTiers([0])).to.deep.equal([1, 2, 3]);
      expect(coerceHealingTiers('1,2,3,4,5')).to.deep.equal([1, 2, 3]);
    });

    it('takes only the words a locator names outright, never the last word of an id', () => {
      expect(textInSelector('id', 'com.app:id/login')).to.equal(null);
      expect(textInSelector('accessibility id', 'Sign in')).to.equal('Sign in');
      expect(textInSelector('xpath', "//android.widget.Button[@text='Sign in']")).to.equal(
        'Sign in',
      );
      expect(textInSelector('xpath', '//*[contains(@content-desc, "Pay now")]')).to.equal(
        'Pay now',
      );
      expect(textInSelector('xpath', '//*[@resource-id="com.app:id/x"]')).to.equal(null);
      expect(textInSelector('-android uiautomator', 'new UiSelector().text("Next")')).to.equal(
        'Next',
      );
      expect(textInSelector('-ios predicate string', "label == 'Done'")).to.equal('Done');
      expect(
        textInSelector('-ios class chain', '**/XCUIElementTypeButton[`name == "Go"`]'),
      ).to.equal('Go');
    });

    it('prefers what the fingerprint learnt to what the locator says', () => {
      const fp = {
        nodeName: 'android.widget.Button',
        attributes: { 'resource-id': 'com.app:id/login', text: 'Log in' },
      };
      expect(hintsFor(fp, 'id', 'com.app:id/login', 'android')).to.deep.equal({
        text: 'Log in',
        description: 'the element with text "Log in"',
      });
      const idOnly = {
        nodeName: 'android.widget.ImageButton',
        attributes: { 'resource-id': 'com.app:id/menu' },
      };
      expect(hintsFor(idOnly, 'id', 'com.app:id/menu', 'android')).to.deep.equal({
        text: null,
        description: 'the element with ID or identifier "menu"',
      });
      expect(hintsFor(null, 'id', 'com.app:id/login', 'android')).to.deep.equal({
        text: null,
        description: null,
      });
    });

    it('reads an XPath from the model strictly', () => {
      expect(xpathIn({ found: true, xpath: '//a[@x="1"]', reason: 'r' })).to.deep.equal({
        xpath: '//a[@x="1"]',
        reason: 'r',
      });
      expect(xpathIn({ recommendedXpath: '(//a)[2]' })!.xpath).to.equal('(//a)[2]');
      expect(xpathIn({ found: false, xpath: '//a' })).to.equal(null);
      expect(xpathIn({ xpath: 'a' })).to.equal(null);
      expect(xpathIn({ xpath: '//a\n//b' })).to.equal(null);
      expect(xpathIn({ xpath: `//${'a'.repeat(2000)}` })).to.equal(null);
    });
  });

  describe('the page source the LLM is sent', () => {
    it('keeps only the allowed attributes, never value nor what was typed', () => {
      const sent = redactedSource(ANDROID_PAGE, 'android')!;
      expect(sent).to.contain('text="Sign in"');
      expect(sent).to.contain('resource-id="com.app:id/email"');
      expect(sent).to.contain('<android.widget.Button');
      for (const secret of ['alice@example.com', 'hunter2', 'secret-value', 'password=']) {
        expect(sent).to.not.contain(secret);
      }
      const ios = redactedSource(IOS_PAGE, 'ios')!;
      expect(ios).to.contain('label="Sign in"');
      expect(ios).to.not.contain('1234');
      expect(redactedSource('not xml', 'android')).to.equal(null);
    });

    it('cuts a long page at the end of an element and says so', () => {
      const many = Array.from(
        { length: 2000 },
        (_, i) => `<android.widget.TextView text="row ${i}" bounds="[0,${i}][10,${i + 1}]"/>`,
      ).join('');
      const sent = redactedSource(`<hierarchy>${many}</hierarchy>`, 'android', 5_000)!;
      expect(sent.length).to.be.lessThan(5_100);
      expect(sent).to.match(/\/>\n<!-- the rest of the page was cut -->$/);
    });
  });

  describe('a place on the screen to an element', () => {
    it('takes the smallest node with an identity that holds the box, never a canvas', () => {
      const nodes = parseSource(ANDROID_PAGE)!;
      expect(
        nodeForBox(nodes, { x: 400, y: 530, width: 200, height: 40 }, 'android')!.attrs[
          'resource-id'
        ],
      ).to.equal('com.app:id/sign_in');
      expect(
        nodeForBox(
          parseSource(CANVAS_PAGE)!,
          { x: 400, y: 530, width: 200, height: 40 },
          'android',
        ),
      ).to.equal(null);
      // Off every element: nothing.
      expect(nodeForBox(nodes, { x: 400, y: 1500, width: 50, height: 20 }, 'android')).to.equal(
        null,
      );
    });
  });

  describe('running the tiers', () => {
    it('tries OCR after Fuzzy XML fails, and answers the real element under the words', async () => {
      const fp = {
        nodeName: 'android.widget.Button',
        attributes: { 'resource-id': 'com.app:id/gone', text: 'Log in' },
      };
      const ocr = new FakeOcr([word('Log', 400, 530, 500, 570), word('in', 510, 530, 560, 570)]);
      const engine = new SelfHealing(store(fp), null, true, { ocr });
      const appium = fakeAppium({
        source: ANDROID_PAGE,
        screenshot: await png(1080, 2220),
        find: (using, value) =>
          using === 'xpath' && value.includes('com.app:id/sign_in') ? 'el-sign-in' : null,
      });
      const s = healingSession(engine);
      const healed = await engine.heal(s, appium.request, {
        ...signIn,
        strategy: 'id',
        selector: 'com.app:id/gone',
      });
      expect(healed).to.include({ tier: 'OCR', healedStrategy: 'xpath', confidence: 0.9 });
      expect(JSON.parse(healed!.reply.body).value[W3C]).to.equal('el-sign-in');
      // Fuzzy XML scored the page first and found nothing clear; one page, one screenshot.
      expect(appium.paths().filter((p) => p.endsWith('/source'))).to.have.length(1);
      expect(appium.paths().filter((p) => p.endsWith('/screenshot'))).to.have.length(1);
      expect(ocr.reads).to.equal(1);
    });

    it('answers a virtual element on a canvas, which the vision commands then act on', async () => {
      const ocr = new FakeOcr([word('Play', 500, 1000, 600, 1050, 95)]);
      const engine = new SelfHealing(store(), null, true, { ocr });
      const appium = fakeAppium({ source: CANVAS_PAGE, screenshot: await png(1080, 2220) });
      const s = healingSession(engine);
      const healed = await engine.heal(s, appium.request, {
        appId: '',
        strategy: 'accessibility id',
        selector: 'Play',
      });
      expect(healed).to.include({
        tier: 'OCR',
        healedStrategy: 'xenon:visual',
        healedSelector: 'ocr:text="Play"',
        requestId: null,
      });
      const id = JSON.parse(healed!.reply.body).value[W3C];
      expect(id).to.match(/^omni_heal_ocr_/);
      expect(s.vision!.get(id)).to.deep.include({
        text: 'Play',
        rect: { x: 500, y: 1000, width: 100, height: 50 },
      });
      // The canvas holds the words, but a click on it would land at its centre: no XPath tried.
      expect(appium.paths().some((p) => p.endsWith('/element'))).to.equal(false);
    });

    it('scales the OCR box to points on iOS before it looks for the element', async () => {
      const ocr = new FakeOcr([word('Sign', 200, 820, 300, 860), word('in', 310, 820, 360, 860)]);
      const engine = new SelfHealing(store(), null, true, { ocr });
      const appium = fakeAppium({
        source: IOS_PAGE,
        screenshot: await png(780, 1688),
        window: { width: 390, height: 844 },
        find: (using, value) => (using === 'xpath' && value.includes('signIn') ? 'el-ios' : null),
      });
      const s = healingSession(engine, { platform: 'ios' });
      const healed = await engine.heal(s, appium.request, {
        appId: '',
        strategy: 'accessibility id',
        selector: 'Sign in',
      });
      expect(healed).to.include({ tier: 'OCR', healedStrategy: 'xpath' });
      expect(healed!.healedSelector).to.contain('signIn');
    });

    it('never fetches anything for a locator it knows nothing about', async () => {
      const engine = new SelfHealing(store(), null, true, {
        ocr: new FakeOcr([]),
        resolver: resolverOf(resolved({ sendPageSource: true })),
      });
      const appium = fakeAppium({ source: ANDROID_PAGE, screenshot: await png(10, 10) });
      const s = healingSession(engine);
      expect(
        await engine.heal(s, appium.request, { appId: '', strategy: 'id', selector: 'x:id/y' }),
      ).to.equal(null);
      expect(appium.calls).to.have.length(0);
    });

    it('asks the AI for the element when OCR reads nothing, and audits first', async () => {
      const audits: any[] = [];
      const vision = fakeVision({ x: 540, y: 1200 });
      const engine = new SelfHealing(store(), null, true, {
        ocr: new FakeOcr([]),
        resolver: resolverOf(resolved()),
        audit: { record: async (e: any) => void audits.push(e) },
        visionAi: () => vision.ai,
      });
      const appium = fakeAppium({ source: CANVAS_PAGE, screenshot: await png(1080, 2220) });
      const s = healingSession(engine);
      const healed = await engine.heal(s, appium.request, {
        appId: '',
        strategy: 'accessibility id',
        selector: 'Settings',
      });
      expect(healed).to.include({
        tier: 'Visual AI',
        healedStrategy: 'xenon:visual',
        confidence: 0.8,
      });
      expect(vision.asked).to.deep.equal(['the element with text "Settings"']);
      const id = JSON.parse(healed!.reply.body).value[W3C];
      expect(id).to.match(/^omni_heal_ai_/);
      expect(s.vision!.get(id)!.rect).to.deep.equal({ x: 520, y: 1180, width: 40, height: 40 });
      expect(audits).to.have.length(1);
      expect(audits[0]).to.deep.include({ action: 'session.ai_vision', orgId: 'org' });
      expect(audits[0].detail).to.deep.equal({
        kind: 'heal',
        provider: 'anthropic',
        model: 'test-model',
        screenshot: true,
        pageSource: false,
      });
    });

    it('sends nothing to AI without a provider, without screenshots, without tier 4, or when the session withholds', async () => {
      const cases: Array<{
        ai: ResolvedAi | null;
        tiers?: TierNumber[];
        aiWithheld?: boolean;
      }> = [
        { ai: null },
        { ai: resolved({ sendScreenshots: false }) },
        { ai: resolved(), tiers: [1, 2, 3] },
        { ai: resolved({ sendPageSource: true }), aiWithheld: true, tiers: [1, 2, 3, 4, 5] },
      ];
      for (const c of cases) {
        const audits: any[] = [];
        const vision = fakeVision({ x: 1, y: 1 });
        let llmCalls = 0;
        const engine = new SelfHealing(store(), null, true, {
          ocr: new FakeOcr([]),
          resolver: resolverOf(c.ai),
          audit: { record: async (e: any) => void audits.push(e) },
          visionAi: () => vision.ai,
          llm: async () => {
            llmCalls++;
            return null;
          },
        });
        const appium = fakeAppium({ source: CANVAS_PAGE, screenshot: await png(100, 100) });
        const s = healingSession(engine, { tiers: c.tiers, aiWithheld: c.aiWithheld });
        expect(
          await engine.heal(s, appium.request, {
            appId: '',
            strategy: 'accessibility id',
            selector: 'Go',
          }),
        ).to.equal(null);
        expect(vision.asked, JSON.stringify(c)).to.have.length(0);
        expect(llmCalls).to.equal(0);
        expect(audits).to.have.length(0);
      }
    });

    it('runs the LLM only with tier 5 named and page source allowed, and keeps typed text home', async () => {
      const questions: LlmQuestion[] = [];
      const audits: any[] = [];
      const make = (ai: ResolvedAi, answer: string) =>
        new SelfHealing(store(), null, true, {
          resolver: resolverOf(ai),
          audit: { record: async (e: any) => void audits.push(e) },
          llm: async (_t, q) => {
            questions.push(q);
            return { xpath: answer, reason: 'the button' };
          },
        });
      const appium = fakeAppium({
        source: ANDROID_PAGE,
        screenshot: await png(100, 100),
        findAll: (xpath) =>
          xpath.includes('sign_in') ? ['el-1'] : xpath.includes('Text') ? ['a', 'b'] : [],
      });
      const key = { appId: '', strategy: 'id', selector: 'com.app:id/login' };

      // Not named: never asked, even with the organisation's leave.
      let engine = make(
        resolved({ sendPageSource: true }),
        '//*[@resource-id="com.app:id/sign_in"]',
      );
      expect(await engine.heal(healingSession(engine), appium.request, key)).to.equal(null);
      // Named, but the organisation keeps its pages.
      engine = make(resolved({ sendPageSource: false }), '//*[@resource-id="com.app:id/sign_in"]');
      expect(
        await engine.heal(healingSession(engine, { tiers: [5] }), appium.request, key),
      ).to.equal(null);
      expect(questions).to.have.length(0);

      engine = make(
        resolved({ sendPageSource: true, sendScreenshots: false }),
        '//*[@resource-id="com.app:id/sign_in"]',
      );
      const healed = await engine.heal(healingSession(engine, { tiers: [5] }), appium.request, key);
      expect(healed).to.include({
        tier: 'LLM',
        healedStrategy: 'xpath',
        healedSelector: '//*[@resource-id="com.app:id/sign_in"]',
        confidence: 0.95,
      });
      expect(JSON.parse(healed!.reply.body).value[W3C]).to.equal('el-1');
      expect(questions).to.have.length(1);
      expect(questions[0].source).to.not.contain('alice@example.com');
      expect(questions[0].source).to.not.contain('hunter2');
      // The organisation sends no screenshots, so none went with the page.
      expect(questions[0].png).to.equal(undefined);
      expect(audits[0].detail).to.deep.include({
        kind: 'heal_llm',
        pageSource: true,
        screenshot: false,
      });

      // An XPath that selects two elements is no heal.
      engine = make(resolved({ sendPageSource: true }), '//android.widget.EditText');
      expect(
        await engine.heal(healingSession(engine, { tiers: [5] }), appium.request, key),
      ).to.equal(null);
    });

    it('stops a heal at its time budget, whatever a tier is waiting on', async () => {
      const engine = new SelfHealing(store(), null, true, {
        ocr: new FakeOcr([], true),
        budgetMs: 1_200,
      });
      const appium = fakeAppium({ source: CANVAS_PAGE, screenshot: await png(100, 100) });
      const started = Date.now();
      const healed = await engine.heal(healingSession(engine), appium.request, {
        appId: '',
        strategy: 'accessibility id',
        selector: 'Play',
      });
      expect(healed).to.equal(null);
      expect(Date.now() - started).to.be.lessThan(2_500);
    });

    it('looks again after the cooldown at a new screen under the same page source, not the same screen', async () => {
      const ocr = new FakeOcr([]);
      const engine = new SelfHealing(store(), null, true, { ocr });
      const screen = { source: CANVAS_PAGE, screenshot: await png(100, 100) };
      const appium = fakeAppium(screen);
      const s = healingSession(engine);
      const key = { appId: '', strategy: 'accessibility id', selector: 'Play' };
      const cooled = () => (s.cooldown.get(`${key.strategy}\u0000${key.selector}`)!.until = 0);
      expect(await engine.heal(s, appium.request, key)).to.equal(null);
      // Within the cooldown: nothing at all.
      expect(await engine.heal(s, appium.request, key)).to.equal(null);
      expect(ocr.reads).to.equal(1);
      // Past it, the same screen is not read again ...
      cooled();
      expect(await engine.heal(s, appium.request, key)).to.equal(null);
      expect(ocr.reads).to.equal(1);
      // ... but the canvas may show something new under the same page source.
      cooled();
      screen.screenshot = await png(100, 101);
      ocr.words = [word('Play', 10, 10, 40, 20)];
      const healed = await engine.heal(s, appium.request, key);
      expect(healed).to.include({ tier: 'OCR' });
      expect(ocr.reads).to.equal(2);
    });

    it('heals by OCR only to the words themselves, never to a word that merely holds them', async () => {
      expect(sameWords('Sign in', 'sign  in')).to.equal(true);
      expect(sameWords('password?', 'Password')).to.equal(true);
      expect(sameWords('Booking', 'OK')).to.equal(false);
      const ocr = new FakeOcr([
        word('Booking', 10, 10, 90, 30),
        word('Notifications', 10, 50, 90, 70),
      ]);
      const engine = new SelfHealing(store(), null, true, { ocr });
      const appium = fakeAppium({ source: CANVAS_PAGE, screenshot: await png(100, 100) });
      for (const selector of ['OK', 'No']) {
        const s = healingSession(engine);
        expect(
          await engine.heal(s, appium.request, {
            appId: '',
            strategy: 'accessibility id',
            selector,
          }),
        ).to.equal(null);
      }
      expect(ocr.reads).to.equal(2);
    });

    it('masks addresses, cards and tokens in what the LLM is sent', async () => {
      const questions: LlmQuestion[] = [];
      const engine = new SelfHealing(store(), null, true, {
        resolver: resolverOf(resolved({ sendPageSource: true, sendScreenshots: false })),
        llm: async (_t, q) => {
          questions.push(q);
          return null;
        },
      });
      const page = `<hierarchy><android.widget.TextView text="Signed in as bob@example.com, card 4111 1111 1111 1111" resource-id="com.app:id/who" bounds="[0,0][100,100]"/></hierarchy>`;
      const appium = fakeAppium({ source: page, screenshot: null });
      await engine.heal(healingSession(engine, { tiers: [5] }), appium.request, {
        appId: '',
        strategy: 'xpath',
        selector: '//*[@text="token=abcdef123456"]',
      });
      expect(questions).to.have.length(1);
      expect(questions[0].source).to.contain('[email]').and.contain('[card]');
      expect(questions[0].source).to.not.contain('bob@example.com');
      expect(questions[0].selector).to.not.contain('abcdef123456');
    });
  });
});
