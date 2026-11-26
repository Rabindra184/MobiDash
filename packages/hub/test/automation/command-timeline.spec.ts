import { expect } from 'chai';
import {
  CommandTimeline,
  clientRequestIdOf,
  describeCommand,
  errorOf,
  templateOf,
} from '../../src/automation/CommandTimeline';
import { evidenceFor, xenonScript } from '../../src/automation/AutomationService';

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

  it('collects failure screenshots and device logs unless the client says not to', () => {
    expect(evidenceFor({})).to.deep.equal({ failure_screenshots: true, device_logs: true });
    expect(
      evidenceFor({ 'xenon:deviceLogs': false, 'xenon:failureScreenshots': false }),
    ).to.deep.equal({ failure_screenshots: false, device_logs: false });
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
