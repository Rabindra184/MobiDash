import { expect } from 'chai';
import {
  attachedFindWith,
  attachedSourceWith,
  attachedStillRunning,
  attachedWindowWith,
  InspectReadError,
  readLater,
  testEnded,
  type WireFetch,
} from '../../web/src/inspector/wire';
import {
  attachInspection,
  makeInspectorClient,
  ReadOnlyError,
} from '../../web/src/inspector/client';

/** A fake Hub that answers one status and body, and keeps what it was sent. */
function fakeHub(status: number, body: unknown) {
  const sent: Array<{ path: string; method: string; body: any }> = [];
  const fetcher: WireFetch = async (path, init) => {
    sent.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      headers: { get: () => null },
    };
  };
  return { fetcher, sent };
}

async function refusal(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a refusal');
}

describe('Live inspector attached to a running test: the dashboard (ADR-0042, amended 2026-11-29)', () => {
  describe('the read-only wire', () => {
    it('reads the source and window from the v1 inspect routes of the session', async () => {
      const src = fakeHub(200, { source: '<hierarchy/>', platform: 'android' });
      expect(await attachedSourceWith(src.fetcher, 's 1')).to.equal('<hierarchy/>');
      expect(src.sent).to.deep.equal([
        { path: '/v1/sessions/s%201/inspect/source', method: 'GET', body: undefined },
      ]);
      const win = fakeHub(200, { width: 1080, height: 2400 });
      expect(await attachedWindowWith(win.fetcher, 's1')).to.deep.equal({
        width: 1080,
        height: 2400,
      });
      expect(win.sent[0].path).to.equal('/v1/sessions/s1/inspect/window');
    });

    it('sends a find with the locator alone: never an action or text', async () => {
      const hub = fakeHub(200, { found: true, count: 1, actionPerformed: 'none', elapsedMs: 3 });
      const found = await attachedFindWith(hub.fetcher, 's1', {
        strategy: 'id',
        selector: 'com.app:id/login',
        action: 'tap',
        text: 'x',
      } as any);
      expect(found.count).to.equal(1);
      expect(hub.sent).to.deep.equal([
        {
          path: '/v1/sessions/s1/inspect/find',
          method: 'POST',
          body: { strategy: 'id', selector: 'com.app:id/login' },
        },
      ]);
    });

    it("carries the Hub's refusal: an ended test, and a read to try again later", async () => {
      const ended = await refusal(
        attachedSourceWith(
          fakeHub(409, { error: 'session_not_running', message: 'it has ended' }).fetcher,
          's1',
        ),
      );
      expect(ended).to.be.instanceOf(InspectReadError);
      expect((ended as InspectReadError).code).to.equal('session_not_running');
      expect(testEnded(ended)).to.equal(true);
      expect(readLater(ended)).to.equal(false);
      const busy = await refusal(
        attachedWindowWith(fakeHub(429, { error: 'inspector_busy' }).fetcher, 's1'),
      );
      expect(readLater(busy)).to.equal(true);
      expect(testEnded(busy)).to.equal(false);
      const forbidden = await refusal(
        attachedSourceWith(
          fakeHub(403, {
            error: 'forbidden',
            message: 'only the creator or an admin may inspect this test',
          }).fetcher,
          's1',
        ),
      );
      expect(forbidden.message).to.equal('only the creator or an admin may inspect this test');
    });

    it("asks the session record, not the test's Appium session, whether the test still runs", async () => {
      const running = fakeHub(200, { status: 'ALLOCATED' });
      await attachedStillRunning(running.fetcher, 's1');
      expect(running.sent[0]).to.include({ path: '/v1/sessions/s1', method: 'GET' });
      const ended = await refusal(
        attachedStillRunning(fakeHub(200, { status: 'ENDED' }).fetcher, 's1'),
      );
      expect(testEnded(ended)).to.equal(true);
      // A failure to ask is not an end.
      await attachedStillRunning(fakeHub(503, {}).fetcher, 's1');
    });
  });

  describe('an attached session', () => {
    /** Every request either transport was asked to send. */
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const transport =
      (base: string): WireFetch =>
      async (path, init) => {
        calls.push({ url: `${base}${path}`, method: init.method, body: init.body });
        const body = path.endsWith('/inspect/source')
          ? { source: '<hierarchy/>', platform: 'android' }
          : path.endsWith('/inspect/find')
            ? { found: false, count: 0, actionPerformed: 'none', elapsedMs: 1 }
            : { status: 'ALLOCATED' };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(body),
          headers: { get: () => null },
        };
      };
    const {
      back,
      elementText,
      endInspection,
      keepAlive,
      pageSource,
      pointer,
      testLocator,
      uiInventory,
      verifyLocator,
    } = makeInspectorClient(transport('/wd/hub'), transport('/xenon/api'));
    beforeEach(() => void (calls.length = 0));

    const s = attachInspection('s1', 'android');
    const locator = { strategy: 'id', selector: 'a', label: 'Resource id' } as any;

    it('reads through the v1 inspect routes, never /wd/hub', async () => {
      expect(s.attached).to.equal(true);
      expect(await pageSource(s)).to.equal('<hierarchy/>');
      expect((await verifyLocator(s, locator)).count).to.equal(0);
      await keepAlive(s);
      expect(calls.map((c) => `${c.method} ${c.url}`)).to.deep.equal([
        'GET /xenon/api/v1/sessions/s1/inspect/source',
        'POST /xenon/api/v1/sessions/s1/inspect/find',
        'GET /xenon/api/v1/sessions/s1',
      ]);
    });

    it('refuses every action before anything is sent, and never ends the test', async () => {
      const at = { x: 1, y: 1 };
      for (const attempt of [
        verifyLocator(s, locator, 'tap'),
        verifyLocator(s, locator, 'sendKeys', 'x'),
        verifyLocator(s, locator, 'clear'),
        elementText(s, locator),
        pointer(s, at, null, 100),
        pointer(s, at, { x: 2, y: 2 }, 0),
        back(s),
        testLocator(s, '-custom:ai-text', 'Sign in'),
        uiInventory(s),
      ]) {
        expect(await refusal(attempt)).to.be.instanceOf(ReadOnlyError);
      }
      await endInspection(s);
      expect(calls).to.deep.equal([]);
    });
  });
});
