import { expect } from 'chai';
import sharp from 'sharp';
import type { HubRequest } from '../../src/healing/SelfHealing';
import type { OcrReader, OcrResult } from '../../src/vision/ocr';
import {
  MAX_VIRTUAL_ELEMENTS,
  VisionCommands,
  VisionError,
  VisionSession,
  colourName,
  positionOf,
} from '../../src/vision/VisionCommands';
import {
  NO_PROVIDER,
  SCREENSHOTS_WITHHELD,
  SESSION_WITHHELD,
  VisionAiError,
  jsonIn,
  pointIn,
  verdictIn,
  visionConfigFromEnv,
  type VisionAi,
} from '../../src/vision/visionAi';
import type { OcrWordBox } from '../../src/vision/ocrTextMatch';

const W3C = 'element-6066-11e4-a52e-4f735466cecf';

/** A blank PNG of the given size: what the fake Appium hands back as the screenshot. */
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
  constructor(words: OcrWordBox[]) {
    this.words = words;
  }
  async read(): Promise<OcrResult> {
    this.reads++;
    return { text: this.words.map((w) => w.text).join(' '), words: this.words };
  }
}

/** A fake Appium behind the tunnel, recording every request. */
function fakeAppium(opts: { screenshot: string; window?: { width: number; height: number } }) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const extra = new Map<string, { status: number; value: unknown }>();
  const request: HubRequest = async (method, path, body) => {
    calls.push({ method, path, body: body ? JSON.parse(body) : undefined });
    const answer = (status: number, value: unknown) => ({
      reply: { status, body: JSON.stringify({ value }) },
      requestId: calls.length,
    });
    const custom = extra.get(`${method} ${path}`);
    if (custom) return answer(custom.status, custom.value);
    if (path.endsWith('/screenshot')) return answer(200, opts.screenshot);
    if (path.endsWith('/window/rect')) {
      return opts.window
        ? answer(200, { x: 0, y: 0, ...opts.window })
        : answer(500, { error: 'unknown error', message: 'no window' });
    }
    if (path.endsWith('/window/size'))
      return answer(500, { error: 'unknown error', message: 'no' });
    if (path.endsWith('/actions')) return answer(200, null);
    return answer(404, { error: 'unknown command', message: path });
  };
  const taps = () =>
    calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/actions'))
      .map((c) => {
        const move = c.body.actions[0].actions[0];
        return { x: move.x, y: move.y };
      });
  return { request, calls, taps, extra };
}

function fakeAi(answer: { x: number; y: number } | null = null): VisionAi & { calls: number } {
  return {
    model: 'test-model',
    calls: 0,
    async locate() {
      this.calls++;
      return answer;
    },
    async describe() {
      this.calls++;
      return 'A sign-in screen.';
    },
    async check() {
      this.calls++;
      return { result: true, reason: 'The banner is shown.' };
    },
  };
}

const ios = () => new VisionSession('org', 'sess', 'appium-1', 'ios');
const android = () => new VisionSession('org', 'sess', 'appium-1', 'android');

async function rejected(promise: Promise<unknown>): Promise<VisionError> {
  try {
    await promise;
  } catch (err) {
    expect(err).to.be.instanceOf(VisionError);
    return err as VisionError;
  }
  throw new Error('expected the command to fail');
}

describe('Vision commands (ADR-0041)', () => {
  describe('text taps', () => {
    it('taps in points on iOS: screenshot pixels over the window size', async () => {
      // A 30 by 60 pixel screenshot of a 10 by 20 point window: three pixels a point.
      const appium = fakeAppium({
        screenshot: await png(30, 60),
        window: { width: 10, height: 20 },
      });
      const vision = new VisionCommands({
        ocr: new FakeOcr([word('OK', 12, 30, 18, 36)]),
        ai: null,
        aiOff: NO_PROVIDER,
      });
      const result: any = await vision.smartTap(ios(), appium.request, { text: 'OK' });
      expect(result.clicked).to.equal(true);
      expect(result.target.rect).to.deep.equal({ x: 4, y: 10, width: 2, height: 2 });
      expect(appium.taps()).to.deep.equal([{ x: 5, y: 11 }]);
    });

    it('taps in pixels on Android, without reading the window', async () => {
      const appium = fakeAppium({ screenshot: await png(30, 60) });
      const vision = new VisionCommands({
        ocr: new FakeOcr([word('OK', 12, 30, 18, 36)]),
        ai: null,
        aiOff: NO_PROVIDER,
      });
      await vision.smartTap(android(), appium.request, { text: 'OK' });
      expect(appium.taps()).to.deep.equal([{ x: 15, y: 33 }]);
      expect(appium.calls.some((c) => c.path.includes('/window'))).to.equal(false);
    });

    it('taps nothing on iOS when the window size cannot be read', async () => {
      const appium = fakeAppium({ screenshot: await png(30, 60) });
      const vision = new VisionCommands({
        ocr: new FakeOcr([word('OK', 12, 30, 18, 36)]),
        ai: null,
        aiOff: NO_PROVIDER,
      });
      const err = await rejected(vision.smartTap(ios(), appium.request, { text: 'OK' }));
      expect(err.message).to.match(/window size/);
      expect(appium.taps()).to.have.length(0);
    });

    it('matches a phrase across words and reports the words it covered', async () => {
      const appium = fakeAppium({ screenshot: await png(400, 400) });
      const ocr = new FakeOcr([
        word('Forgot', 100, 200, 160, 224),
        word('password?', 166, 200, 260, 224),
      ]);
      const vision = new VisionCommands({ ocr, ai: null, aiOff: NO_PROVIDER });
      const result: any = await vision.omniClick(android(), appium.request, {
        text: 'forgot PASSWORD',
      });
      expect(result.target.text).to.equal('Forgot password?');
      expect(result.target.confidence).to.equal(0.9);
    });

    it('clamps the index to the last match and answers no match without tapping', async () => {
      const appium = fakeAppium({ screenshot: await png(400, 400) });
      const ocr = new FakeOcr([word('Buy', 10, 10, 40, 30, 95), word('Buy', 10, 300, 40, 320, 80)]);
      const vision = new VisionCommands({ ocr, ai: null, aiOff: NO_PROVIDER });
      const last: any = await vision.omniClick(android(), appium.request, {
        text: 'buy',
        index: 5,
      });
      expect(last.target.y).to.equal(310);
      const none: any = await vision.omniClick(android(), appium.request, { text: 'Sell' });
      expect(none).to.deep.equal({ clicked: false, message: 'No OCR match found for text "Sell"' });
      expect(appium.taps()).to.have.length(1);
    });

    it('refuses an empty text or a bad index as an invalid argument', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      const vision = new VisionCommands({ ocr: new FakeOcr([]), ai: null, aiOff: NO_PROVIDER });
      expect((await rejected(vision.omniClick(android(), appium.request, {}))).status).to.equal(
        400,
      );
      expect(
        (await rejected(vision.omniClick(android(), appium.request, { text: 'a', index: 0 })))
          .message,
      ).to.equal('index must be >= 1');
    });
  });

  describe('AI', () => {
    it('refuses an icon tap with the reason when the lab sends no screenshots, and sends nothing', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      const vision = new VisionCommands({
        ocr: new FakeOcr([]),
        ai: null,
        aiOff: SCREENSHOTS_WITHHELD,
      });
      const err = await rejected(
        vision.smartTap(android(), appium.request, { icon: 'back arrow icon' }),
      );
      expect(err.error).to.equal('unsupported operation');
      expect(err.message).to.equal(SCREENSHOTS_WITHHELD);
      expect(appium.calls).to.have.length(0);
    });

    it('withholds a session that said xenon:aiVision false, even when the lab sends', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      const ai = fakeAi({ x: 5, y: 5 });
      const vision = new VisionCommands({ ocr: new FakeOcr([]), ai, aiOff: '' });
      const s = new VisionSession('org', 'sess', 'appium-1', 'android', true);
      expect((await rejected(vision.visualTap(s, appium.request, { icon: 'x' }))).message).to.equal(
        SESSION_WITHHELD,
      );
      expect(ai.calls).to.equal(0);
    });

    it('taps the centre of what the AI located, in points on iOS, and audits the call', async () => {
      const appium = fakeAppium({
        screenshot: await png(30, 60),
        window: { width: 10, height: 20 },
      });
      const audited: any[] = [];
      const vision = new VisionCommands({
        ocr: new FakeOcr([]),
        ai: fakeAi({ x: 15, y: 33 }),
        aiOff: '',
        audit: { record: async (e) => void audited.push(e) },
      });
      const result: any = await vision.smartTap(ios(), appium.request, { icon: 'back arrow icon' });
      expect(result.clicked).to.equal(true);
      expect(appium.taps()).to.deep.equal([{ x: 5, y: 11 }]);
      expect(audited).to.deep.equal([
        {
          orgId: 'org',
          action: 'session.ai_vision',
          target: { type: 'session', id: 'sess' },
          detail: { kind: 'locate', provider: 'anthropic', model: 'test-model' },
        },
      ]);
    });

    it('answers no visual match without tapping when the AI found nothing', async () => {
      const appium = fakeAppium({ screenshot: await png(30, 60) });
      const vision = new VisionCommands({ ocr: new FakeOcr([]), ai: fakeAi(null), aiOff: '' });
      const result: any = await vision.visualTap(android(), appium.request, {
        description: 'gear',
      });
      expect(result).to.deep.equal({
        clicked: false,
        message: 'No visual match found for icon "gear"',
      });
      expect(appium.taps()).to.have.length(0);
    });

    it('keeps the OCR text of analyzeScreen when the AI is off, saying why', async () => {
      const appium = fakeAppium({ screenshot: await png(30, 60) });
      const vision = new VisionCommands({
        ocr: new FakeOcr([word('Hi', 1, 1, 9, 9)]),
        ai: null,
        aiOff: NO_PROVIDER,
      });
      const result: any = await vision.analyzeScreen(android(), appium.request);
      expect(result.ocr.text).to.equal('Hi');
      expect(result.ocr.words[0].bbox).to.deep.equal({ x0: 1, y0: 1, x1: 9, y1: 9 });
      expect(result.ai_insights).to.equal(null);
      expect(result.ai_insights_error).to.equal(NO_PROVIDER);
    });

    it("answers assertVisualState with the AI's verdict, and refuses an empty condition", async () => {
      const appium = fakeAppium({ screenshot: await png(30, 60) });
      const vision = new VisionCommands({ ocr: new FakeOcr([]), ai: fakeAi(), aiOff: '' });
      expect(
        await vision.assertVisualState(android(), appium.request, ['the banner shows']),
      ).to.deep.equal({
        result: true,
        message: 'The banner is shown.',
      });
      expect(
        (
          await rejected(
            vision.assertVisualState(android(), appium.request, [{ instruction: ' ' }]),
          )
        ).status,
      ).to.equal(400);
    });

    it('reads answers strictly: a point on the image, a true or false verdict', () => {
      expect(jsonIn('```json\n{"x": 3, "y": 4}\n```')).to.deep.equal({ x: 3, y: 4 });
      expect(() => jsonIn('no idea')).to.throw(VisionAiError);
      expect(pointIn({ x: 3, y: 4 }, 10, 10)).to.deep.equal({ x: 3, y: 4 });
      expect(pointIn({ x: 30, y: 4 }, 10, 10)).to.equal(null);
      expect(pointIn({ found: false }, 10, 10)).to.equal(null);
      expect(verdictIn({ result: 'false', message: 'no' })).to.deep.equal({
        result: false,
        reason: 'no',
      });
      expect(() => verdictIn({ result: 'maybe' })).to.throw(/true or false/);
    });

    it('sends screenshots only when the operator also set XENON_AI_SCREENSHOTS=send', () => {
      const env = { XENON_AI_PROVIDER: 'anthropic', XENON_ANTHROPIC_API_KEY: 'k' };
      expect(visionConfigFromEnv({})).to.deep.equal({ off: NO_PROVIDER });
      expect(visionConfigFromEnv(env)).to.deep.equal({ off: SCREENSHOTS_WITHHELD });
      expect(visionConfigFromEnv({ ...env, XENON_AI_SCREENSHOTS: 'send' })).to.have.property(
        'config',
      );
    });
  });

  describe('AI locators and virtual elements', () => {
    it('finds by OCR above 60% confidence, and acts on the element only for its own session', async () => {
      const appium = fakeAppium({ screenshot: await png(400, 400) });
      const ocr = new FakeOcr([
        word('Sign', 100, 200, 140, 224, 90),
        word('in', 146, 200, 180, 224, 90),
        word('Sign', 0, 0, 10, 10, 40),
      ]);
      const vision = new VisionCommands({
        ocr,
        ai: null,
        aiOff: NO_PROVIDER,
        now: () => 1,
        random: () => 0.5,
      });
      const mine = android();
      const refs: any = await vision.find(mine, appium.request, '-custom:ai-text', 'Sign in', true);
      expect(refs).to.have.length(1);
      const id = refs[0][W3C];
      expect(id).to.match(/^omni_ocr_/);
      expect(await vision.element(mine, appium.request, 'GET', id, '/text', undefined)).to.equal(
        'Sign in',
      );
      expect(
        await vision.element(mine, appium.request, 'GET', id, '/rect', undefined),
      ).to.deep.equal({
        x: 100,
        y: 200,
        width: 80,
        height: 24,
      });
      await vision.element(mine, appium.request, 'POST', id, '/click', '{}');
      expect(appium.taps()).to.deep.equal([{ x: 140, y: 212 }]);
      const other = new VisionSession('org', 'other', 'appium-2', 'android');
      const err = await rejected(vision.element(other, appium.request, 'POST', id, '/click', '{}'));
      expect(err.error).to.equal('no such element');
      expect(appium.taps()).to.have.length(1);
    });

    it('answers no such element for a single find that matched nothing, and [] for many', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      const vision = new VisionCommands({ ocr: new FakeOcr([]), ai: null, aiOff: NO_PROVIDER });
      expect(
        await vision.find(android(), appium.request, '-custom:ai-text', 'x', true),
      ).to.deep.equal([]);
      const err = await rejected(
        vision.find(android(), appium.request, '-custom:ai-text', 'x', false),
      );
      expect(err.status).to.equal(404);
      expect(err.message).to.equal(
        'Xenon found nothing on the screen matching -custom:ai-text "x".',
      );
    });

    it('reads no text from an element the AI found, and refuses commands it does not answer', async () => {
      const appium = fakeAppium({ screenshot: await png(100, 100) });
      const vision = new VisionCommands({
        ocr: new FakeOcr([]),
        ai: fakeAi({ x: 50, y: 50 }),
        aiOff: '',
      });
      const s = android();
      const ref: any = await vision.find(s, appium.request, '-custom:ai-icon', 'cart', false);
      const id = ref[W3C];
      expect(id).to.match(/^omni_ai_/);
      expect(
        (await rejected(vision.element(s, appium.request, 'GET', id, '/text', undefined))).error,
      ).to.equal('unsupported operation');
      expect(
        (await rejected(vision.element(s, appium.request, 'GET', id, '/attribute/name', undefined)))
          .error,
      ).to.equal('unsupported operation');
      expect(await vision.element(s, appium.request, 'GET', id, '/displayed', undefined)).to.equal(
        true,
      );
    });

    it('keeps at most 1,000 elements a session, dropping the oldest', () => {
      const s = android();
      for (let i = 0; i <= MAX_VIRTUAL_ELEMENTS; i++) {
        s.remember({
          id: `omni_ocr_${i}`,
          rect: { x: 0, y: 0, width: 1, height: 1 },
          confidence: 1,
        });
      }
      expect(s.size).to.equal(MAX_VIRTUAL_ELEMENTS);
      expect(s.get('omni_ocr_0')).to.equal(undefined);
      expect(s.get(`omni_ocr_${MAX_VIRTUAL_ELEMENTS}`)).to.not.equal(undefined);
    });
  });

  describe('uiInventory', () => {
    it('lists the words, most confident first, with position, neighbours and colour, once per screen', async () => {
      const appium = fakeAppium({ screenshot: await png(300, 300) });
      const ocr = new FakeOcr([
        word('Title', 100, 10, 200, 30, 80),
        word('Name', 100, 140, 150, 160, 95),
        word('Save', 200, 142, 250, 158, 90),
      ]);
      let now = 1_000;
      const vision = new VisionCommands({ ocr, ai: null, aiOff: NO_PROVIDER, now: () => now });
      const s = android();
      const items: any = await vision.uiInventory(s, appium.request, {});
      expect(items.map((i: any) => i.text)).to.deep.equal(['Name', 'Save', 'Title']);
      expect(items[0]).to.deep.equal({
        text: 'Name',
        color: 'white',
        position: 'middle center',
        aligned: 'aligned',
        above: 'Title',
        below: null,
        icon: null,
        icon_color: null,
        icon_category: null,
      });
      expect(items[2].aligned).to.equal('not aligned');
      await vision.uiInventory(s, appium.request, { maxItems: 1 });
      expect(ocr.reads).to.equal(1);
      now += 10_001;
      expect(await vision.uiInventory(s, appium.request, { maxItems: 1 })).to.have.length(1);
      expect(ocr.reads).to.equal(2);
    });

    it("names colours by the plugin's buckets and positions by thirds", () => {
      expect(colourName(250, 250, 250)).to.equal('white');
      expect(colourName(10, 10, 10)).to.equal('black');
      expect(colourName(220, 30, 30)).to.equal('red');
      expect(colourName(30, 60, 220)).to.equal('blue');
      expect(positionOf(word('a', 0, 0, 10, 10), 300, 300)).to.equal('top left');
      expect(positionOf(word('a', 280, 280, 290, 290), 300, 300)).to.equal('bottom right');
    });
  });

  describe('verify-locator', () => {
    it('reports an ambiguous locator and refuses to act on it', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      appium.extra.set('POST /session/appium-1/elements', {
        status: 200,
        value: [{ [W3C]: 'e1' }, { [W3C]: 'e2' }],
      });
      const vision = new VisionCommands({
        ocr: new FakeOcr([]),
        ai: null,
        aiOff: NO_PROVIDER,
        now: () => 0,
      });
      const result: any = await vision.verifyLocator(android(), appium.request, {
        strategy: 'id',
        selector: 'buy',
        action: 'tap',
      });
      expect(result).to.deep.equal({
        found: true,
        count: 2,
        actionPerformed: 'none',
        actionError: 'Refusing to tap: 2 elements match. Narrow the locator first.',
        elapsedMs: 0,
      });
      expect(appium.calls.some((c) => c.path.endsWith('/click'))).to.equal(false);
    });

    it('measures and taps a locator that matches exactly one element', async () => {
      const appium = fakeAppium({ screenshot: await png(10, 10) });
      appium.extra.set('POST /session/appium-1/elements', {
        status: 200,
        value: [{ [W3C]: 'e1' }],
      });
      appium.extra.set('GET /session/appium-1/element/e1/rect', {
        status: 200,
        value: { x: 1, y: 2, width: 3, height: 4 },
      });
      appium.extra.set('POST /session/appium-1/element/e1/click', { status: 200, value: null });
      const vision = new VisionCommands({
        ocr: new FakeOcr([]),
        ai: null,
        aiOff: NO_PROVIDER,
        now: () => 0,
      });
      expect(
        await vision.verifyLocator(android(), appium.request, {
          strategy: 'id',
          selector: 'buy',
          action: 'tap',
        }),
      ).to.deep.equal({
        found: true,
        count: 1,
        rect: { x: 1, y: 2, width: 3, height: 4 },
        actionPerformed: 'tap',
        elapsedMs: 0,
      });
    });
  });
});
