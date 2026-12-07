import { expect } from 'chai';
import {
  CommandTimeline,
  clientRequestIdOf,
  describeCommand,
  errorOf,
  templateOf,
} from '../../src/automation/CommandTimeline';
import {
  StepShots,
  changesScreen,
  evidenceFor,
  stepScreenshotsRequested,
  xenonScript,
} from '../../src/automation/AutomationService';

describe('Appium command timeline (XEN-123)', () => {
  it('names W3C commands and keeps the locator of a find', () => {
    expect(templateOf('/element/0a1b-2c/click')).to.equal('/element/:id/click');
    expect(templateOf('/element/active')).to.equal('/element/active');
    expect(templateOf('/element/x/attribute/content-desc')).to.equal(
      '/element/:id/attribute/:name',
    );
    expect(
      describeCommand('POST', '/element', '{"using":"id","value":"com.app:id/login"}'),
    ).to.deep.equal({
      name: 'find element',
      detail: 'id com.app:id/login',
      typing: false,
    });
    expect(describeCommand('POST', '/element/e1/click', '{}').name).to.equal('click');
    expect(describeCommand('DELETE', '').name).to.equal('end session');
    expect(describeCommand('GET', '/element/e1/attribute/checked')).to.include({
      name: 'get attribute',
      detail: 'checked',
    });
    expect(describeCommand('POST', '/appium/unknown/thing', '{}').name).to.equal(
      'POST /appium/unknown/thing',
    );
  });

  it('never keeps what was typed, a script body or a URL', () => {
    const typed = describeCommand('POST', '/element/e1/value', '{"text":"hunter2"}');
    expect(typed).to.deep.equal({ name: 'send keys', detail: null, typing: true });
    expect(
      describeCommand('POST', '/execute/sync', '{"script":"mobile: swipe","args":[{"x":1}]}'),
    ).to.deep.include({ name: 'execute mobile: swipe', detail: null });
    const script = describeCommand('POST', '/execute/sync', '{"script":"return document.cookie"}');
    expect(script).to.deep.include({ name: 'execute script', detail: null });
    expect(describeCommand('POST', '/url', '{"url":"https://x/?token=abc"}').detail).to.equal(null);
  });

  it('reads the W3C error and drops the stacktrace', () => {
    expect(errorOf(200, '{"value":null}')).to.equal(null);
    const body = JSON.stringify({
      value: { error: 'no such element', message: 'x'.repeat(5000), stacktrace: 'at foo' },
    });
    const failure = errorOf(404, body)!;
    expect(failure.error).to.equal('no such element');
    expect(failure.message!.length).to.equal(1000);
    expect(errorOf(502, 'not json')).to.deep.equal({ error: null, message: null });
  });

  it('takes a client request id only when it is a plain token', () => {
    expect(clientRequestIdOf({ 'x-request-id': 'abc-1' })).to.equal('abc-1');
    expect(clientRequestIdOf({ traceparent: '00-4bf9-00f0-01' })).to.equal('00-4bf9-00f0-01');
    expect(clientRequestIdOf({ 'x-request-id': 'has space' })).to.equal(null);
    expect(clientRequestIdOf({ 'x-request-id': 'x'.repeat(129) })).to.equal(null);
  });

  it('recognises the scripts the Hub answers itself and nothing else', () => {
    expect(xenonScript('{"script":"xenon: step","args":[{"name":"a"}]}')).to.deep.equal({
      kind: 'step',
      args: [{ name: 'a' }],
    });
    expect(xenonScript('{"script":"xenon:status","args":["passed"]}')).to.deep.equal({
      kind: 'status',
      args: ['passed'],
    });
    expect(xenonScript('{"script":"mobile: swipe"}')).to.equal(null);
    expect(xenonScript('{"script":"xenon: step; evil()"}')).to.equal(null);
    expect(xenonScript('nope')).to.equal(null);
  });

  it('collects failure screenshots, device logs and their crashes unless the client says not to', () => {
    expect(evidenceFor({})).to.deep.equal({
      failure_screenshots: true,
      device_logs: true,
      debug_log: false,
      crashes: true,
    });
    expect(
      evidenceFor({ 'xenon:deviceLogs': false, 'xenon:failureScreenshots': false }),
    ).to.deep.equal({
      failure_screenshots: false,
      device_logs: false,
      debug_log: false,
      crashes: false,
    });
    // Appium's own log is the one thing a test has to ask for.
    expect(evidenceFor({ 'xenon:debugLog': true }).debug_log).to.equal(true);
  });

  it('takes a screenshot only after a command that can change the screen, and not for failures', () => {
    for (const rest of [
      '/element/e1/click',
      '/element/e1/value',
      '/element/e1/clear',
      '/actions',
      '/url',
      '/back',
      '/alert/accept',
      '/execute/sync',
      '/appium/device/press_keycode',
    ]) {
      expect(changesScreen('POST', rest, 200), rest).to.equal(true);
    }
    for (const [method, rest, status] of [
      ['POST', '/element', 200],
      ['POST', '/elements', 200],
      ['GET', '/source', 200],
      ['GET', '/screenshot', 200],
      ['POST', '/timeouts', 200],
      ['POST', '/element/e1/click', 404],
      ['DELETE', '', 200],
    ] as const) {
      expect(changesScreen(method, rest, status), `${method} ${rest} ${status}`).to.equal(false);
    }
    expect(stepScreenshotsRequested({ 'xenon:screenshotOnEveryCommand': true })).to.equal(true);
    expect(stepScreenshotsRequested({})).to.equal(false);
  });

  it('takes step screenshots in order, one at a time, up to its cap, and drops what waits too long', async () => {
    const order: string[] = [];
    let running = 0;
    let overlapped = false;
    const job = (name: string) => async () => {
      running++;
      overlapped ||= running > 1;
      await new Promise((r) => setTimeout(r, 5));
      order.push(name);
      running--;
    };
    const shots = new StepShots(3, 2);
    expect(shots.enqueue(job('a'))).to.equal(true);
    expect(shots.enqueue(job('b'))).to.equal(true);
    // Two are waiting: the third is dropped, and does not spend the cap.
    expect(shots.enqueue(job('dropped'))).to.equal(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(shots.enqueue(job('c'))).to.equal(true);
    await new Promise((r) => setTimeout(r, 20));
    // The cap of three is spent.
    expect(shots.enqueue(job('over'))).to.equal(false);
    expect(order).to.deep.equal(['a', 'b', 'c']);
    expect(overlapped).to.equal(false);
  });

  it('files a screenshot on an entry still queued, or on its row once written', async () => {
    const updates: any[] = [];
    const db = {
      sessionCommand: {
        createMany: async () => undefined,
        updateMany: async (arg: any) => void updates.push(arg),
      },
    };
    const timeline = new CommandTimeline(db);
    const cursor = timeline.cursor('org', 'sess');
    const queued = timeline.record(cursor, {
      kind: 'command',
      name: 'tap',
      startedAt: new Date(),
      durationMs: 1,
    })!;
    await timeline.attachScreenshot(cursor, queued, 'art-1');
    expect(updates).to.have.length(0);
    await timeline.flush();
    await timeline.attachScreenshot(cursor, queued, 'art-2');
    expect(updates).to.deep.equal([
      {
        where: { id: queued, organizationId: 'org', sessionId: 'sess' },
        data: { screenshotArtifactId: 'art-2' },
      },
    ]);
  });

  it('queues an action effect with its typed check and time, and nulls without one', async () => {
    const written: any[] = [];
    const timeline = new CommandTimeline({
      sessionCommand: { createMany: async ({ data }: any) => void written.push(...data) },
    });
    const cursor = timeline.cursor('org', 'sess');
    const base = { kind: 'command' as const, name: 'click', startedAt: new Date(), durationMs: 1 };
    timeline.record(cursor, {
      ...base,
      effect: { result: 'unknown', reason: 'blind', typed: 'matched', ms: 412 },
    });
    timeline.record(cursor, base);
    await timeline.flush();
    expect(written[0]).to.include({
      effect: 'unknown',
      effectReason: 'blind',
      typedCheck: 'matched',
      effectMs: 412,
    });
    expect(written[1]).to.include({
      effect: null,
      effectReason: null,
      typedCheck: null,
      effectMs: null,
    });
  });

  it('rewrites an effect on a queued entry, or on its row once written, and never throws', async () => {
    const updates: any[] = [];
    let fail = false;
    const written: any[] = [];
    const db = {
      sessionCommand: {
        createMany: async ({ data }: any) => void written.push(...data),
        updateMany: async (arg: any) => {
          if (fail) throw new Error('database down');
          updates.push(arg);
        },
      },
    };
    const timeline = new CommandTimeline(db);
    const cursor = timeline.cursor('org', 'sess');
    const id = timeline.record(cursor, {
      kind: 'command',
      name: 'click',
      startedAt: new Date(),
      durationMs: 1,
      effect: { result: 'no_effect', reason: null, typed: 'mismatch', ms: 90 },
    })!;
    await timeline.attachEffect(cursor, id, { result: 'unknown', reason: 'late' });
    expect(updates).to.have.length(0);
    await timeline.flush();
    expect(written[0]).to.include({
      effect: 'unknown',
      effectReason: 'late',
      typedCheck: 'mismatch',
      effectMs: 90,
    });
    await timeline.attachEffect(cursor, id, { result: 'changed', reason: null });
    expect(updates).to.deep.equal([
      {
        where: { id, organizationId: 'org', sessionId: 'sess' },
        data: { effect: 'changed', effectReason: null },
      },
    ]);
    fail = true;
    await timeline.attachEffect(cursor, id, { result: 'changed', reason: null });
  });

  it('stops recording a session at its cap and never blocks on the database', async () => {
    const written: any[] = [];
    const db = {
      sessionCommand: {
        createMany: async ({ data }: any) => {
          written.push(...data);
          throw new Error('database down');
        },
      },
    };
    const timeline = new CommandTimeline(db, { maxPerSession: 2 });
    const cursor = timeline.cursor('org', 's');
    const entry = { kind: 'command' as const, name: 'click', startedAt: new Date(), durationMs: 3 };
    expect(timeline.record(cursor, entry)).to.be.a('string');
    expect(timeline.record(cursor, entry)).to.be.a('string');
    expect(timeline.record(cursor, entry)).to.equal(null);
    expect(cursor.truncated).to.equal(true);
    // A failed write is dropped, not thrown at the caller.
    await timeline.flush();
    expect(written.map((r) => r.seq)).to.deep.equal([0, 1]);
  });
});
