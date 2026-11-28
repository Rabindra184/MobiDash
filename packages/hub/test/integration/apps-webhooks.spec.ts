import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';
import { WebhookDispatcher } from '../../src/webhooks/WebhookDispatcher';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { DeviceBlockManager } from '../../src/reservation/DeviceBlockManager';
import { EventBus, WebhookEventTypes } from '@xenon/core';

describe('Integration: Apps + Webhooks + Reservations', () => {
  afterEach(() => {
    sinon.restore();
    EventBus.removeAllListeners();
  });

  describe('Session start → webhook dispatch flow', () => {
    it('should dispatch webhook when session.start is emitted on the event bus', async () => {
      const httpPost = sinon.stub().resolves({ status: 200 });
      const deliveryLog = {
        logAttempt: sinon.stub().resolves(),
        markSuccess: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
      };

      const registryPrisma = {
        webhookConfig: {
          findMany: sinon.stub().resolves([
            {
              id: 'wh-1',
              url: 'https://ci-webhook.example.com/notify',
              type: 'generic',
              events: '["session.start"]',
              active: true,
            },
          ]),
        },
      };

      const registry = new WebhookRegistry(registryPrisma);
      const dispatcher = new WebhookDispatcher(registry, httpPost, deliveryLog as any, {
        backoffBaseMs: 0,
      });

      // Simulate wiring dispatcher to the event bus
      EventBus.on(WebhookEventTypes.SESSION_START, (payload: any) => {
        dispatcher.dispatch(WebhookEventTypes.SESSION_START, payload);
      });

      // Emit the event — this mimics what SessionRouter does internally
      EventBus.emit(WebhookEventTypes.SESSION_START, {
        sessionId: 'sess-integration-1',
        udid: 'device-abc',
        platform: 'android',
      });

      // Give the async dispatch a tick to run
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      expect(httpPost.calledOnce).to.be.true;
      const postedBody = httpPost.firstCall.args[1];
      expect(postedBody.event).to.equal('session.start');
      expect(postedBody.payload.sessionId).to.equal('sess-integration-1');
    });
  });

  describe('Reservation blocks allocation', () => {
    it('reserved device should have reservedBy set after reserve()', async () => {
      // Reservations are leases now; the lease service is stubbed at its boundary.
      const leases = {
        listActive: sinon.stub().resolves([]),
        reserve: sinon.stub().resolves({
          lease: {
            id: 'lease-1',
            ownerId: 'ci-user',
            acquiredAt: new Date(),
            expiresAt: new Date(Date.now() + 3600000),
            note: 'CI lock',
          },
          device: { id: 'db-1', udid: 'dev-1', host: 'node-1', name: 'Pixel', platform: 'android' },
        }),
      };

      const manager = new ReservationManager(leases as any, {});
      const result = await manager.reserve('org_default', 'dev-1', 'ci-user', '1h', 'CI lock');
      expect(result.reservedBy).to.equal('ci-user');
      expect(leases.reserve.firstCall.args[0]).to.include({ udid: 'dev-1', reservedBy: 'ci-user' });
    });
  });

  describe('Block prevents allocation', () => {
    it('blocking a device puts it in maintenance', async () => {
      // Blocking is the MAINTENANCE lifecycle state now; the admin service is stubbed here and
      // exercised against a real database in device-admin.pg.spec.ts.
      const admin = { enterMaintenance: sinon.stub().resolves('MAINTENANCE') };

      const blockMgr = new DeviceBlockManager({}, admin as any);
      await blockMgr.blockDevice('org_default', 'dev-1');

      expect(admin.enterMaintenance.firstCall.args.slice(0, 2)).to.deep.equal([
        'org_default',
        'dev-1',
      ]);
    });
  });
});
