import { expect } from 'chai';
import type { Principal } from '../../src/auth/principal';
import { mayInspectSession } from '../../src/auth/sessionOwnership';
import {
  DENY_AUDIT_WINDOW_MS,
  InspectError,
  plainUiSelector,
  SessionInspector,
} from '../../src/automation/SessionInspector';

const ORG = 'org_1';
const W3C = 'element-6066-11e4-a52e-4f735466cecf';

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
    ...extra,
  };
}

const creator = principal('alice');
const engineer = principal('bob');
const admin = principal('carol', { role: 'org_admin' });

/** A fake running test: what reached its tunnel, and a clock the test moves. */
function rig(
  opts: {
    running?: boolean;
    matches?: number;
    slow?: Promise<void>;
    slowAudit?: Promise<void>;
  } = {},
) {
  const sent: Array<{ method: string; path: string; body?: string }> = [];
  const audited: any[] = [];
  let now = 1_000_000;
  let running = opts.running ?? true;
  const reply = (status: number, value: unknown) => ({
    reply: { status, body: JSON.stringify({ value }) },
    requestId: sent.length,
  });
  const inspector = new SessionInspector({
    now: () => now,
    sessions: {
      creatorOf: async (id, orgId) =>
        id === 's1' && orgId === ORG ? { createdByType: 'user', createdById: 'alice' } : null,
    },
    audit: {
      record: async (e: any) => {
        if (opts.slowAudit) await opts.slowAudit;
        audited.push(e);
      },
    } as any,
    automation: {
      inspectTarget: (orgId: string, sessionId: string) =>
        running && orgId === ORG && sessionId === 's1'
          ? {
              appiumId: 'ap1',
              platform: 'Android',
              device: { id: 'dev-1', udid: 'pixel' },
              request: async (method: string, path: string, body?: string) => {
                sent.push({ method, path, body });
                if (opts.slow) await opts.slow;
                if (path.endsWith('/source')) return reply(200, '<hierarchy/>');
                if (path.endsWith('/window/rect'))
                  return reply(200, { x: 0, y: 0, width: 1080, height: 2400 });
                if (path.endsWith('/elements')) {
                  const n = opts.matches ?? 1;
                  return reply(
                    200,
                    Array.from({ length: n }, (_, i) => ({ [W3C]: `el-${i}` })),
                  );
                }
                if (path.endsWith('/rect')) return reply(200, { x: 1, y: 2, width: 3, height: 4 });
                return reply(404, { error: 'unknown command', message: path });
              },
            }
          : null,
    } as any,
  });
  return {
    inspector,
    sent,
    audited,
    tick: (ms: number) => void (now += ms),
    end: () => void (running = false),
  };
}

async function refusal(p: Promise<unknown>): Promise<InspectError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof InspectError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('Live inspector attached to a running test (ADR-0042, amended 2026-11-29)', () => {
  describe('who may attach', () => {
    const owner = { createdByType: 'user', createdById: 'alice' };
    it("lets the session's creator and an admin with devices:control attach", () => {
      expect(mayInspectSession(creator, owner)).to.equal(true);
      expect(mayInspectSession(admin, owner)).to.equal(true);
      expect(mayInspectSession(principal('p', { platformAdmin: true }), owner)).to.equal(true);
    });

    it('refuses an engineer who did not create it, and an admin key narrowed below control', () => {
      expect(mayInspectSession(engineer, owner)).to.equal(false);
      expect(
        mayInspectSession(principal('c', { role: 'org_admin', scopes: ['artifacts:read'] }), owner),
      ).to.equal(false);
      // devices:maintain is not needed to read: control is.
      expect(
        mayInspectSession(
          principal('c', { role: 'org_admin', scopes: ['devices:control'] }),
          owner,
        ),
      ).to.equal(true);
    });

    it('refuses a creator whose key can no longer drive sessions unless it is an admin', () => {
      expect(
        mayInspectSession(principal('alice', { scopes: ['devices:control'] }), owner),
      ).to.equal(false);
      expect(mayInspectSession(creator, null)).to.equal(false);
    });
  });

  it('reads the source and window through the test session, and audits the attach once', async () => {
    const { inspector, sent, audited, tick } = rig();
    expect(await inspector.source(creator, 's1')).to.deep.equal({
      source: '<hierarchy/>',
      platform: 'android',
    });
    expect(await inspector.window(creator, 's1')).to.deep.equal({ width: 1080, height: 2400 });
    tick(1000);
    await inspector.source(creator, 's1');
    expect(sent.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
      'GET /session/ap1/source',
      'GET /session/ap1/window/rect',
      'GET /session/ap1/source',
    ]);
    expect(audited).to.have.length(1);
    expect(audited[0]).to.deep.include({
      action: 'session.inspector_attach',
      outcome: 'success',
      target: { type: 'session', id: 's1' },
    });
    expect(audited[0].detail).to.deep.equal({ deviceId: 'dev-1', udid: 'pixel', creator: true });
    // An admin attaching is audited on their own.
    await inspector.source(admin, 's1');
    expect(audited).to.have.length(2);
    expect(audited[1].detail.creator).to.equal(false);
  });

  it('finds with POST /elements and the rect only, ignoring any action or text', async () => {
    const { inspector, sent, audited } = rig();
    const found = await inspector.find(creator, 's1', {
      strategy: 'id',
      selector: 'com.app:id/login',
      action: 'tap',
      text: 'secret',
    });
    expect(found).to.include({ found: true, count: 1, actionPerformed: 'none' });
    expect(found.rect).to.deep.equal({ x: 1, y: 2, width: 3, height: 4 });
    expect(sent.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
      'POST /session/ap1/elements',
      'GET /session/ap1/element/el-0/rect',
    ]);
    expect(JSON.parse(sent[0].body!)).to.deep.equal({ using: 'id', value: 'com.app:id/login' });
    // No locator in the audit trail.
    expect(JSON.stringify(audited)).to.not.include('com.app:id/login');
  });

  it('counts several matches without a rect, and refuses the Hub-only and unknown strategies', async () => {
    const { inspector, sent } = rig({ matches: 3 });
    const found = await inspector.find(creator, 's1', { strategy: 'xpath', selector: '//a' });
    expect(found).to.include({ found: true, count: 3 });
    expect(found.rect).to.equal(undefined);
    for (const strategy of ['-custom:ai-text', '-custom:ai-icon', 'css selector', '']) {
      const err = await refusal(inspector.find(creator, 's1', { strategy, selector: 'x' }));
      expect(err.status).to.equal(400);
    }
    const empty = await refusal(inspector.find(creator, 's1', { strategy: 'id', selector: '' }));
    expect(empty.status).to.equal(400);
    expect(sent).to.have.length(1);
  });

  it('refuses another viewer with 403, another organisation and an unknown session with 404', async () => {
    const { inspector, sent, audited } = rig();
    expect((await refusal(inspector.source(engineer, 's1'))).status).to.equal(403);
    expect(audited[0]).to.include({ action: 'session.inspector_attach', outcome: 'failure' });
    const stranger = principal('alice', { orgId: 'org_2' });
    expect((await refusal(inspector.source(stranger, 's1'))).status).to.equal(404);
    expect((await refusal(inspector.source(creator, 'nope'))).status).to.equal(404);
    expect(sent).to.have.length(0);
  });

  it('answers 409 once the test is no longer running', async () => {
    const r = rig();
    await r.inspector.source(creator, 's1');
    r.end();
    r.tick(5000);
    const err = await refusal(r.inspector.window(creator, 's1'));
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('session_not_running');
  });

  it('allows one source read a second per viewer, with a Retry-After', async () => {
    const { inspector, tick } = rig();
    await inspector.source(creator, 's1');
    const err = await refusal(inspector.source(creator, 's1'));
    expect(err.status).to.equal(429);
    expect(err.code).to.equal('rate_limited');
    expect(err.retryAfterMs).to.be.greaterThan(0);
    // Another kind has its own rate, and another viewer theirs.
    await inspector.window(creator, 's1');
    await inspector.source(admin, 's1');
    tick(1001);
    await inspector.source(creator, 's1');
  });

  it('runs one read of a session at a time, whoever asks, and refuses the next', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const { inspector, sent } = rig({ slow });
    const first = inspector.source(creator, 's1');
    await new Promise((r) => setImmediate(r));
    const err = await refusal(inspector.window(admin, 's1'));
    expect(err.status).to.equal(429);
    expect(err.code).to.equal('inspector_busy');
    release();
    await first;
    expect(sent).to.have.length(1);
    await inspector.window(admin, 's1');
  });

  it('holds the one-read lock while the attach is audited, so two first reads cannot both run', async () => {
    let release!: () => void;
    const slowAudit = new Promise<void>((r) => (release = r));
    const { inspector, sent } = rig({ slowAudit });
    const first = inspector.source(creator, 's1');
    await new Promise((r) => setImmediate(r));
    const err = await refusal(inspector.window(admin, 's1'));
    expect(err.code).to.equal('inspector_busy');
    release();
    await first;
    expect(sent).to.have.length(1);
  });

  describe('-android uiautomator, which UiAutomator2 runs as code', () => {
    it('takes plain UiSelector chains', () => {
      for (const ok of [
        'new UiSelector().text("Sign in")',
        'new UiSelector().resourceId("com.app:id/login").instance(0)',
        'new UiSelector().className("android.widget.Button").enabled(true)',
        'new UiSelector().text("say \\"hi\\"; new UiScrollable")',
        'new UiSelector().className("x").childSelector(new UiSelector().text("y"))',
        '  new UiSelector() .description("Back")  ',
      ]) {
        expect(plainUiSelector(ok), ok).to.equal(true);
      }
    });

    it('refuses UiScrollable, statements and anything not on UiSelector', () => {
      for (const bad of [
        'new UiScrollable(new UiSelector().scrollable(true)).flingToEnd(10)',
        'new UiScrollable(new UiSelector().scrollable(true)).scrollIntoView(new UiSelector().text("x"))',
        'new UiSelector().text("a"); new UiScrollable(new UiSelector()).scrollToEnd(5)',
        'new UiSelector().text("a").scrollForward()',
        'new UiSelector().childSelector(new UiScrollable(new UiSelector()))',
        'text("a")',
        'new UiSelector().text("unterminated)',
        'newUiSelector().text("a")',
      ]) {
        expect(plainUiSelector(bad), bad).to.equal(false);
      }
    });

    it('refuses a UiScrollable find with 400 before anything reaches the device', async () => {
      const { inspector, sent } = rig();
      const err = await refusal(
        inspector.find(creator, 's1', {
          strategy: '-android uiautomator',
          selector: 'new UiScrollable(new UiSelector().scrollable(true)).flingToEnd(10)',
        }),
      );
      expect(err.status).to.equal(400);
      expect(err.code).to.equal('invalid_selector');
      expect(sent).to.have.length(0);
      await inspector.find(creator, 's1', {
        strategy: '-android uiautomator',
        selector: 'new UiSelector().text("Sign in")',
      });
      expect(sent.map((r) => r.path)).to.include('/session/ap1/elements');
    });
  });

  it('audits a refused viewer once in a while, not once per refusal', async () => {
    const { inspector, audited, tick } = rig();
    for (let i = 0; i < 50; i++) {
      expect((await refusal(inspector.source(engineer, 's1'))).status).to.equal(403);
    }
    expect(audited.filter((e) => e.outcome === 'failure')).to.have.length(1);
    tick(DENY_AUDIT_WINDOW_MS + 1);
    await refusal(inspector.source(engineer, 's1'));
    expect(audited.filter((e) => e.outcome === 'failure')).to.have.length(2);
  });

  it('stays busy until every request of a read has settled, late replies included', async () => {
    const { inspector } = rig();
    let settle!: () => void;
    // A target whose request answered (timed out) but whose device reply has not landed yet.
    (inspector as any).options.automation = {
      inspectTarget: () => ({
        appiumId: 'ap1',
        platform: 'android',
        device: { id: 'dev-1', udid: 'pixel' },
        request: async () => ({
          reply: { status: 504, body: JSON.stringify({ value: { message: 'no answer' } }) },
          requestId: 1,
        }),
        whenSettled: (done: () => void) => (settle = done),
      }),
    };
    expect((await refusal(inspector.source(creator, 's1'))).status).to.equal(504);
    expect((await refusal(inspector.window(admin, 's1'))).code).to.equal('inspector_busy');
    settle();
    await inspector.window(admin, 's1').catch((err) => {
      expect(err.code).to.not.equal('inspector_busy');
    });
  });
});
