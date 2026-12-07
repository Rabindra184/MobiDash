import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ActionEffectChecker,
  realClock,
  type Clock,
  type TimedRequest,
} from '../../src/automation/ActionEffectChecker';
import {
  EFFECT_BUDGET_MS,
  EFFECT_READ_TIMEOUT_MS,
  SETTLE_INTERVAL_MS,
  type CheckedAction,
  type EffectOutcome,
} from '../../src/automation/actionEffect';
import type { TunnelAnswer } from '../../src/healing/SelfHealing';

const android = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">` +
  `<android.widget.FrameLayout resource-id="root" bounds="[0,0][1000,2000]">${inner}</android.widget.FrameLayout>` +
  `</hierarchy>`;

const screenA = android(
  '<android.widget.Button resource-id="go" text="Go" enabled="true" bounds="[100,100][300,200]"/>' +
    '<android.widget.EditText resource-id="name" text="" hint="Name" bounds="[100,300][900,400]"/>' +
    '<android.widget.EditText resource-id="pin" text="" password="true" bounds="[100,500][900,600]"/>' +
    '<android.widget.EditText resource-id="q" text="" hint="Search" bounds="[100,700][900,800]"/>' +
    // Fields inside a wrapper with the very same rect, as Material's text input layout dumps.
    '<android.widget.LinearLayout resource-id="wrap" bounds="[100,900][900,1000]">' +
    '<android.widget.EditText resource-id="email" text="" hint="Email" bounds="[100,900][900,1000]"/>' +
    '</android.widget.LinearLayout>' +
    '<android.widget.LinearLayout resource-id="wrap2" bounds="[100,1100][900,1200]">' +
    '<android.widget.EditText resource-id="pin2" text="" password="true" bounds="[100,1100][900,1200]"/>' +
    '</android.widget.LinearLayout>',
);
const screenB = android(
  '<android.widget.Button resource-id="go" text="Done" enabled="true" bounds="[100,100][300,200]"/>',
);
// A canvas: one childless element over the whole screen, as a game or map dumps.
const canvas = android('<android.view.View resource-id="game" bounds="[0,0][1000,2000]"/>');

const iosScreen =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App" x="0" y="0" width="400" height="800">' +
  '<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="email" x="20" y="100" width="360" height="40"/>' +
  '</XCUIElementTypeApplication>';

const ok = (value: unknown): TunnelAnswer['reply'] => ({
  status: 200,
  body: JSON.stringify({ value }),
});
const fail = (status: number): TunnelAnswer['reply'] => ({
  status,
  body: JSON.stringify({ value: { error: 'unknown error', message: 'x' } }),
});

const SOURCE = 'GET /source';
const rect = (x: number, y: number, width: number, height: number) => ok({ x, y, width, height });

type Step = {
  reply: TunnelAnswer['reply'];
  /** Clock milliseconds the read takes. */
  takes?: number;
  /** Hold the read's settled callback instead of calling it. */
  hold?: boolean;
  /** Runs when the read is answered (an abort, say). */
  then?: () => void;
};

class FakeClock implements Clock {
  t = 0;
  sleeps: number[] = [];
  now() {
    return this.t;
  }
  async sleep(ms: number, _signal?: AbortSignal) {
    this.sleeps.push(ms);
    this.t += ms;
  }
}

/**
 * A scripted tunnel: each `METHOD path` has a queue of answers; its last one repeats. A read that
 * would take longer than the timeout it was given answers 504 at the timeout and settles later,
 * as `forward` does.
 */
function tunnel(clock: FakeClock, routes: Record<string, Array<Step | TunnelAnswer['reply']>>) {
  const calls: string[] = [];
  const timeouts: number[] = [];
  const held: Array<() => void> = [];
  const request: TimedRequest = async (method, path, _body, timeoutMs, onSettled) => {
    const key = `${method} ${path}`;
    calls.push(key);
    timeouts.push(timeoutMs);
    const queue = routes[key];
    if (!queue || !queue.length) throw new Error(`unscripted ${key}`);
    const raw = queue.length > 1 ? queue.shift()! : queue[0];
    const step: Step = 'reply' in raw ? raw : { reply: raw };
    const takes = step.takes ?? 0;
    if (takes > timeoutMs) {
      clock.t += timeoutMs;
      if (onSettled) held.push(onSettled);
      return {
        reply: { status: 504, body: '{"value":{"error":"timeout"}}' },
        requestId: calls.length,
      };
    }
    clock.t += takes;
    step.then?.();
    if (step.hold) {
      if (onSettled) held.push(onSettled);
    } else onSettled?.();
    return { reply: step.reply, requestId: calls.length };
  };
  return { request, calls, timeouts, held };
}

const androidInfo = {
  platform: 'android' as const,
  automationName: 'UiAutomator2',
  settleMs: 1000,
};
const click: CheckedAction = { kind: 'click', elementId: 'e1' };
const back: CheckedAction = { kind: 'back', elementId: null };
const type = (id = 'e2'): CheckedAction => ({ kind: 'type', elementId: id });

/** An `act` that records itself in the call list and takes `takes` ms. */
function actor(
  clock: FakeClock,
  calls: string[],
  status = 200,
  takes = 0,
  label = 'act',
): { act: () => Promise<TunnelAnswer>; count: () => number } {
  let n = 0;
  return {
    act: async () => {
      n++;
      calls.push(label);
      clock.t += takes;
      return { reply: { status, body: '{"value":null}' }, requestId: 99 };
    },
    count: () => n,
  };
}

describe('ActionEffectChecker', () => {
  it('says changed when the screen differs after the action, and acts once', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, {
      [SOURCE]: [ok(screenA), ok(screenB)],
      'GET /element/e1/rect': [rect(100, 100, 200, 100)],
    });
    const a = actor(clock, t.calls);
    const checker = new ActionEffectChecker(androidInfo, t.request, clock);
    const out = await checker.run(click, undefined, a.act);
    assert.deepEqual(
      { result: out.effect?.result, reason: out.effect?.reason, typed: out.effect?.typed },
      { result: 'changed', reason: null, typed: null },
    );
    assert.equal(a.count(), 1);
    assert.equal(out.result.reply.status, 200);
    assert.equal(out.correct, null);
    assert.deepEqual(t.calls, [SOURCE, 'GET /element/e1/rect', 'act', SOURCE]);
    assert.ok(t.timeouts.every((ms) => ms <= EFFECT_READ_TIMEOUT_MS));
  });

  it('counts only the time spent reading and settling, never the action itself', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, {
      [SOURCE]: [
        { reply: ok(screenA), takes: 100 },
        { reply: ok(screenB), takes: 150 },
      ],
    });
    const a = actor(clock, t.calls, 200, 5000);
    const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
      back,
      undefined,
      a.act,
    );
    assert.equal(out.effect?.result, 'changed');
    assert.equal(out.effect?.ms, 250);
  });

  it('says no_effect after re-reading an unchanged screen every 200 ms until the settle time', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, {
      [SOURCE]: [ok(screenA)],
      'GET /element/e1/rect': [rect(100, 100, 200, 100)],
    });
    const a = actor(clock, t.calls);
    const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
      click,
      undefined,
      a.act,
    );
    assert.equal(out.effect?.result, 'no_effect');
    assert.equal(out.effect?.reason, null);
    const after = t.calls.slice(t.calls.indexOf('act') + 1);
    // Reads at 0, 200, 400, 600, 800 and 1000 ms after the reply.
    assert.equal(after.length, 6);
    assert.ok(after.every((c) => c === SOURCE));
    assert.ok(clock.sleeps.every((ms) => ms === SETTLE_INTERVAL_MS));
    assert.equal(out.effect?.ms, 1000);
  });

  it('reads the screen once after the action when the settle time is zero', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, { [SOURCE]: [ok(screenA)] });
    const a = actor(clock, t.calls);
    const out = await new ActionEffectChecker(
      { ...androidInfo, settleMs: 0 },
      t.request,
      clock,
    ).run(back, undefined, a.act);
    assert.equal(out.effect?.result, 'no_effect');
    assert.deepEqual(t.calls, [SOURCE, 'act', SOURCE]);
  });

  it('records no effect, and reads nothing after, when the command itself failed', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, {
      [SOURCE]: [ok(screenA)],
      'GET /element/e1/rect': [rect(100, 100, 200, 100)],
    });
    const a = actor(clock, t.calls, 404);
    const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
      click,
      undefined,
      a.act,
    );
    assert.equal(out.effect, null);
    // The before-reads were the check's time though there is no verdict, so the caller can leave
    // them out of the command's duration.
    assert.ok(out.ms >= 0 && Number.isFinite(out.ms));
    assert.equal(out.result.reply.status, 404);
    assert.deepEqual(t.calls, [SOURCE, 'GET /element/e1/rect', 'act']);
  });

  describe('blind', () => {
    it('says unknown/blind when the click lands on a full-screen childless element', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, {
        [SOURCE]: [ok(canvas)],
        'GET /element/e1/rect': [rect(400, 900, 200, 200)],
      });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        click,
        undefined,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'blind']);
    });

    it('says unknown/blind for pointer actions whose move has an element origin', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA)] });
      const body = JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger',
            actions: [
              {
                type: 'pointerMove',
                origin: { 'element-6066-11e4-a52e-4f735466cecf': 'e1' },
                x: 0,
                y: 0,
              },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        { kind: 'actions', elementId: null },
        body,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'blind']);
    });

    it('keeps no_effect for a viewport tap on an ordinary element', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA)] });
      const body = JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger',
            actions: [
              { type: 'pointerMove', x: 150, y: 150 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        { kind: 'actions', elementId: null },
        body,
        actor(clock, t.calls).act,
      );
      assert.equal(out.effect?.result, 'no_effect');
    });
  });

  describe('typed', () => {
    const typedRun = async (
      field: TunnelAnswer['reply'],
      sent: string,
      fieldRect = rect(100, 300, 800, 100),
    ) => {
      const clock = new FakeClock();
      const t = tunnel(clock, {
        [SOURCE]: [ok(screenA), ok(screenB)],
        'GET /element/e2/rect': [fieldRect],
        'GET /element/e2/attribute/text': [field],
      });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        type(),
        JSON.stringify({ text: sent }),
        actor(clock, t.calls).act,
      );
      return { out, calls: t.calls };
    };

    it('says matched when the Android field holds the typed text', async () => {
      const { out, calls } = await typedRun(ok('hello world'), 'hello');
      assert.equal(out.effect?.typed, 'matched');
      assert.ok(calls.includes('GET /element/e2/attribute/text'));
    });

    it('says mismatch when the field holds something else', async () => {
      const { out } = await typedRun(ok('help'), 'hello');
      assert.equal(out.effect?.typed, 'mismatch');
    });

    it('treats a field that shows only its hint as empty', async () => {
      // An empty Android field may answer its hint as its text.
      const { out } = await typedRun(ok('Name'), 'xyz');
      assert.equal(out.effect?.typed, 'mismatch');
    });

    it('says unreadable when the field shows its hint and the hint holds the typed text', async () => {
      // "Search" typed into a field hinted "Search": typed, or empty showing its hint? No telling.
      const search = await typedRun(ok('Search'), 'Search', rect(100, 700, 800, 100));
      assert.equal(search.out.effect?.typed, 'unreadable');
      const name = await typedRun(ok('Name'), 'Na');
      assert.equal(name.out.effect?.typed, 'unreadable');
    });

    it('reads a field that shares its rect with a wrapper', async () => {
      const { out, calls } = await typedRun(ok('a@b.c'), 'a@b.c', rect(100, 900, 800, 100));
      assert.equal(out.effect?.typed, 'matched');
      assert.ok(calls.includes('GET /element/e2/attribute/text'));
    });

    it('takes the hint from the wrapped field, not the wrapper before it', async () => {
      const { out } = await typedRun(ok('Email'), 'Em', rect(100, 900, 800, 100));
      assert.equal(out.effect?.typed, 'unreadable');
    });

    it('says unreadable, without reading, for a password field inside a same-rect wrapper', async () => {
      const { out, calls } = await typedRun(ok('••••'), '1234', rect(100, 1100, 800, 100));
      assert.equal(out.effect?.typed, 'unreadable');
      assert.ok(!calls.includes('GET /element/e2/attribute/text'));
    });

    it('says unreadable for a password field, without reading it', async () => {
      const { out, calls } = await typedRun(ok('••••'), '1234', rect(100, 500, 800, 100));
      assert.equal(out.effect?.typed, 'unreadable');
      assert.ok(!calls.includes('GET /element/e2/attribute/text'));
    });

    it('says unreadable when the field cannot be found in the tree', async () => {
      const { out } = await typedRun(ok('other'), 'hello', rect(1, 1, 7, 7));
      assert.equal(out.effect?.typed, 'unreadable');
    });

    it('says unreadable when the field read fails', async () => {
      const { out } = await typedRun(fail(500), 'hello');
      assert.equal(out.effect?.typed, 'unreadable');
      assert.equal(out.effect?.result, 'changed');
    });

    it('reads the value attribute on iOS', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, {
        [SOURCE]: [ok(iosScreen), ok(iosScreen.replace('name="email"', 'name="email" value="a"'))],
        'GET /element/e2/rect': [rect(20, 100, 360, 40)],
        'GET /element/e2/attribute/value': [ok('a@b.c')],
      });
      const out = await new ActionEffectChecker(
        { platform: 'ios', automationName: 'XCUITest', settleMs: 1000 },
        t.request,
        clock,
      ).run(type(), JSON.stringify({ text: 'a@b.c' }), actor(clock, t.calls).act);
      assert.equal(out.effect?.typed, 'matched');
      assert.ok(t.calls.includes('GET /element/e2/attribute/value'));
    });

    it('never puts the typed text in the outcome', async () => {
      const secret = 'zq-very-private-9';
      for (const field of [ok(secret), ok('x'), fail(500)]) {
        const { out } = await typedRun(field, secret);
        assert.ok(!JSON.stringify(out.effect).includes(secret));
        assert.ok(!JSON.stringify({ ...out, result: null }).includes(secret));
      }
    });
  });

  describe('reasons', () => {
    it('says unsupported, with no read, for an unknown platform or another driver', async () => {
      for (const info of [
        { platform: null, automationName: 'UiAutomator2', settleMs: 1000 },
        { platform: 'android' as const, automationName: 'Espresso', settleMs: 1000 },
        { platform: 'android' as const, automationName: null, settleMs: 1000 },
      ]) {
        const clock = new FakeClock();
        const t = tunnel(clock, {});
        const a = actor(clock, t.calls);
        const out = await new ActionEffectChecker(info, t.request, clock).run(
          click,
          undefined,
          a.act,
        );
        assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'unsupported']);
        assert.deepEqual(t.calls, ['act']);
      }
    });

    it('matches the driver name in any case', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA), ok(screenB)] });
      const out = await new ActionEffectChecker(
        { ...androidInfo, automationName: 'uiautomator2' },
        t.request,
        clock,
      ).run(back, undefined, actor(clock, t.calls).act);
      assert.equal(out.effect?.result, 'changed');
    });

    it('says webview with no read in a webview context, and checks again back in NATIVE_APP', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA), ok(screenB)] });
      const checker = new ActionEffectChecker(androidInfo, t.request, clock);
      checker.noteContext('/context', '{"name":"WEBVIEW_x"}', 200);
      const out = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'webview']);
      assert.deepEqual(t.calls, ['act']);

      // A refused switch changes nothing.
      checker.noteContext('/context', '{"name":"NATIVE_APP"}', 500);
      const still = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(still.effect?.reason, 'webview');

      checker.noteContext('/context', '{"name":"NATIVE_APP"}', 200);
      const back2 = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(back2.effect?.result, 'changed');
    });

    it('says timeout when a read answers 504', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA), fail(504)] });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        back,
        undefined,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'timeout']);
    });

    it('says read_failed when a read answers another error', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA), fail(500)] });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        back,
        undefined,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
    });

    it('skips the after-reads when the before-read fails, and still acts once', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [fail(500)] });
      const a = actor(clock, t.calls);
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        back,
        undefined,
        a.act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
      assert.deepEqual(t.calls, [SOURCE, 'act']);
      assert.equal(a.count(), 1);
    });

    it('skips the after-reads when the element rect cannot be read', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, {
        [SOURCE]: [ok(screenA)],
        'GET /element/e1/rect': [fail(404)],
      });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        click,
        undefined,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
      assert.deepEqual(t.calls, [SOURCE, 'GET /element/e1/rect', 'act']);
    });

    it('turns a request that throws into read_failed, never a rejection', async () => {
      const clock = new FakeClock();
      let n = 0;
      const request: TimedRequest = async () => {
        n++;
        if (n === 1) return { reply: ok(screenA), requestId: 1 };
        throw new Error('tunnel gone');
      };
      const out = await new ActionEffectChecker(androidInfo, request, clock).run(
        back,
        undefined,
        actor(clock, []).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
    });

    it('says budget when the check would run past its budget, and never asks for more', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, {
        [SOURCE]: [
          { reply: ok(screenA), takes: 4900 },
          { reply: ok(screenA), takes: 1000 },
        ],
      });
      const out = await new ActionEffectChecker(
        { ...androidInfo, settleMs: 3000 },
        t.request,
        clock,
      ).run(back, undefined, actor(clock, t.calls).act);
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'budget']);
      assert.ok(out.effect!.ms <= EFFECT_BUDGET_MS);
      // The last read was given only what was left of the budget.
      assert.ok(t.timeouts[t.timeouts.length - 1] < EFFECT_READ_TIMEOUT_MS);
    });

    it('lets an action that throws propagate and sends no after-reads', async () => {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [ok(screenA)] });
      const checker = new ActionEffectChecker(androidInfo, t.request, clock);
      const boom = new Error('socket closed');
      let acted = 0;
      await assert.rejects(
        checker.run(back, undefined, async () => {
          acted++;
          throw boom;
        }),
        (err) => err === boom,
      );
      assert.equal(acted, 1);
      assert.deepEqual(t.calls, [SOURCE]);

      // A failed run does not block the next one.
      t.calls.length = 0;
      const next = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(next.effect?.result, 'no_effect');
    });
  });

  it('suspends checking after a read times out until that read settles', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, {
      [SOURCE]: [ok(screenA), { reply: ok(screenA), takes: 99_999 }, ok(screenA), ok(screenB)],
    });
    const checker = new ActionEffectChecker(androidInfo, t.request, clock);
    const first = await checker.run(back, undefined, actor(clock, t.calls).act);
    assert.deepEqual([first.effect?.result, first.effect?.reason], ['unknown', 'timeout']);
    assert.equal(t.held.length, 1);

    t.calls.length = 0;
    const second = await checker.run(back, undefined, actor(clock, t.calls).act);
    assert.deepEqual([second.effect?.result, second.effect?.reason], ['unknown', 'timeout']);
    assert.deepEqual(t.calls, ['act']);

    t.held[0]();
    t.calls.length = 0;
    const third = await checker.run(back, undefined, actor(clock, t.calls).act);
    assert.equal(third.effect?.result, 'changed');
    assert.deepEqual(t.calls, [SOURCE, 'act', SOURCE]);
  });

  it('does not suspend for a 504 the device itself answered (already settled)', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, { [SOURCE]: [ok(screenA), fail(504), ok(screenA), ok(screenB)] });
    const checker = new ActionEffectChecker(androidInfo, t.request, clock);
    const first = await checker.run(back, undefined, actor(clock, t.calls).act);
    assert.equal(first.effect?.reason, 'timeout');
    const second = await checker.run(back, undefined, actor(clock, t.calls).act);
    assert.equal(second.effect?.result, 'changed');
  });

  it('stops reading and says unknown when the client hangs up during the settle loop', async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const t = tunnel(clock, {
      [SOURCE]: [ok(screenA), ok(screenA), { reply: ok(screenA), then: () => controller.abort() }],
    });
    const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
      back,
      undefined,
      actor(clock, t.calls).act,
      controller.signal,
    );
    assert.equal(out.effect?.result, 'unknown');
    // Before, then two after-reads; nothing once aborted.
    assert.deepEqual(t.calls, [SOURCE, 'act', SOURCE, SOURCE]);
  });

  describe('late correction', () => {
    const noEffect: EffectOutcome = { result: 'no_effect', reason: null, typed: null, ms: 1000 };
    const setup = () => {
      const clock = new FakeClock();
      const routes: Record<string, Array<Step | TunnelAnswer['reply']>> = {
        [SOURCE]: [ok(screenA)],
      };
      const t = tunnel(clock, routes);
      const checker = new ActionEffectChecker({ ...androidInfo, settleMs: 0 }, t.request, clock);
      return { clock, routes, t, checker };
    };

    it('names the earlier no_effect row when the screen changed before the next action', async () => {
      const { clock, routes, t, checker } = setup();
      const first = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(first.effect?.result, 'no_effect');
      checker.noteRecorded('row-1', first.effect!);

      routes[SOURCE] = [ok(screenB)];
      const second = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(second.correct, 'row-1');

      routes[SOURCE] = [ok(screenA)];
      const third = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(third.correct, null);
    });

    it('names nothing when the screen is as the no_effect left it', async () => {
      const { clock, t, checker } = setup();
      const first = await checker.run(back, undefined, actor(clock, t.calls).act);
      checker.noteRecorded('row-1', first.effect!);
      const second = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(second.correct, null);
    });

    it('arms nothing for a row that was not no_effect', async () => {
      const { clock, routes, t, checker } = setup();
      await checker.run(back, undefined, actor(clock, t.calls).act);
      checker.noteRecorded('row-1', { ...noEffect, result: 'changed' });
      routes[SOURCE] = [ok(screenB)];
      const second = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(second.correct, null);
    });

    it('arms each row with its own signature when two checked commands were queued', async () => {
      const { clock, routes, t, checker } = setup();
      // A ends no_effect on screen A, B ends no_effect on screen B.
      routes[SOURCE] = [ok(screenA), ok(screenA), ok(screenB), ok(screenB)];
      const [a, b] = await Promise.all([
        checker.run(back, undefined, actor(clock, t.calls).act),
        checker.run(back, undefined, actor(clock, t.calls).act),
      ]);
      assert.equal(a.effect?.result, 'no_effect');
      assert.equal(b.effect?.result, 'no_effect');
      checker.noteRecorded('rowA', a.effect!);
      checker.noteRecorded('rowB', b.effect!);

      routes[SOURCE] = [ok(canvas)];
      const c = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(c.correct, 'rowB');
    });

    it('arms nothing for a row whose next command has already run', async () => {
      // Not a regression test: it held before the per-outcome signatures too.
      const { clock, routes, t, checker } = setup();
      routes[SOURCE] = [ok(screenA), ok(screenA), ok(screenB), ok(canvas)];
      const [a, b] = await Promise.all([
        checker.run(back, undefined, actor(clock, t.calls).act),
        checker.run(back, undefined, actor(clock, t.calls).act),
      ]);
      assert.equal(a.effect?.result, 'no_effect');
      assert.equal(b.effect?.result, 'changed');
      checker.noteRecorded('rowA', a.effect!);
      routes[SOURCE] = [ok(screenB)];
      const c = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(c.correct, null);
    });

    it('forgets the no_effect once an unchecked command ran after it', async () => {
      const { clock, routes, t, checker } = setup();
      const first = await checker.run(back, undefined, actor(clock, t.calls).act);
      checker.noteRecorded('row-1', first.effect!);
      checker.noteUncheckedAction();
      routes[SOURCE] = [ok(screenB)];
      const second = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(second.correct, null);
    });

    it('forgets it too when the unchecked command comes before the row is recorded', async () => {
      const { clock, routes, t, checker } = setup();
      const first = await checker.run(back, undefined, actor(clock, t.calls).act);
      checker.noteUncheckedAction();
      checker.noteRecorded('row-1', first.effect!);
      routes[SOURCE] = [ok(screenB)];
      const second = await checker.run(back, undefined, actor(clock, t.calls).act);
      assert.equal(second.correct, null);
    });
  });

  describe('the real clock', () => {
    it('resolves a sleep early when the signal aborts', async () => {
      const controller = new AbortController();
      const started = Date.now();
      const pending = realClock.sleep(10_000, controller.signal);
      setImmediate(() => controller.abort());
      await pending;
      assert.ok(Date.now() - started < 1000);
    });

    it('resolves at once for a signal already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const started = Date.now();
      await realClock.sleep(10_000, controller.signal);
      assert.ok(Date.now() - started < 1000);
    });

    it('removes its abort listener when the sleep ends either way', async () => {
      for (const abort of [false, true]) {
        const controller = new AbortController();
        const signal = controller.signal;
        const added: unknown[] = [];
        const removed: unknown[] = [];
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        (signal as any).addEventListener = (type: string, listener: any, options?: any) => {
          added.push(listener);
          add(type, listener, options);
        };
        (signal as any).removeEventListener = (type: string, listener: any, options?: any) => {
          removed.push(listener);
          remove(type, listener, options);
        };
        const pending = realClock.sleep(abort ? 10_000 : 5, signal);
        if (abort) setImmediate(() => controller.abort());
        await pending;
        assert.equal(added.length, 1);
        assert.deepEqual(removed, added);
      }
    });
  });

  it('never interleaves the reads of two runs started together', async () => {
    const clock = new FakeClock();
    const t = tunnel(clock, { [SOURCE]: [ok(screenA), ok(screenB)] });
    const checker = new ActionEffectChecker({ ...androidInfo, settleMs: 0 }, t.request, clock);
    const [a, b] = await Promise.all([
      checker.run(back, undefined, actor(clock, t.calls, 200, 0, 'act-A').act),
      checker.run(back, undefined, actor(clock, t.calls, 200, 0, 'act-B').act),
    ]);
    assert.ok(a.effect && b.effect);
    assert.deepEqual(t.calls, [SOURCE, 'act-A', SOURCE, SOURCE, 'act-B', SOURCE]);
  });

  it('says read_failed, never no_effect, when a read answers an HTML page', async () => {
    const html = '<html><head><title>x</title></head><body><p>hi</p></body></html>';
    for (const before of [
      ok(html),
      { status: 200, body: html },
      { status: 200, body: '<html><body>Bad Gateway</body></html>' },
    ]) {
      const clock = new FakeClock();
      const t = tunnel(clock, { [SOURCE]: [before, ok(screenA)] });
      const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
        back,
        undefined,
        actor(clock, t.calls).act,
      );
      assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
    }
    // And an HTML after-read is not "the same screen" either.
    const clock = new FakeClock();
    const t = tunnel(clock, { [SOURCE]: [ok(screenA), ok(html)] });
    const out = await new ActionEffectChecker(androidInfo, t.request, clock).run(
      back,
      undefined,
      actor(clock, t.calls).act,
    );
    assert.deepEqual([out.effect?.result, out.effect?.reason], ['unknown', 'read_failed']);
    assert.deepEqual(t.calls, [SOURCE, 'act', SOURCE]);
  });

  it('works with no self-healing anywhere: built from session facts and its own context record', () => {
    const checker = new ActionEffectChecker(androidInfo, async () => {
      throw new Error('not called');
    });
    checker.noteContext('/context', '{"name":"WEBVIEW_1"}', 200);
    const src = readFileSync(
      join(__dirname, '../../src/automation/ActionEffectChecker.ts'),
      'utf8',
    );
    // Only the answer's type is shared with healing; nothing of its runtime.
    const lines = src.split('\n').filter((l) => /from '\.\.\/healing\/SelfHealing'/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^import type /);
  });
});
