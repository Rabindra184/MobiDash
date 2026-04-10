import { expect } from 'chai';
import {
  NodeEvents,
  HubEvents,
  AllocatePayload,
  SessionStartedPayload,
  SessionEndedPayload,
  RegisterPayload,
  DeviceInfo,
} from '../src/events';

describe('WebSocket Event Contracts', () => {
  describe('NodeEvents', () => {
    it('should export all required node event names', () => {
      expect(NodeEvents.REGISTER).to.equal('node:register');
      expect(NodeEvents.HEARTBEAT).to.equal('node:heartbeat');
      expect(NodeEvents.DEVICE_UPDATE).to.equal('node:device_update');
      expect(NodeEvents.SESSION_STARTED).to.equal('node:session_started');
      expect(NodeEvents.SESSION_ENDED).to.equal('node:session_ended');
    });
  });

  describe('HubEvents', () => {
    it('should export all required hub event names', () => {
      expect(HubEvents.ALLOCATE).to.equal('hub:allocate');
      expect(HubEvents.RELEASE).to.equal('hub:release');
      expect(HubEvents.NODE_ACK).to.equal('hub:node_ack');
      expect(HubEvents.NODE_REJECTED).to.equal('hub:node_rejected');
    });
  });

  describe('AllocatePayload shape', () => {
    it('should accept a valid AllocatePayload', () => {
      const payload: AllocatePayload = {
        sessionId: 'sess-1',
        deviceUdid: 'emulator-5554',
        capabilities: { platformName: 'Android' },
        traceId: 'trace-abc123',
      };
      expect(payload.sessionId).to.equal('sess-1');
      expect(payload.traceId).to.equal('trace-abc123');
    });
  });

  describe('RegisterPayload shape', () => {
    it('should accept a valid RegisterPayload', () => {
      const device: DeviceInfo = {
        udid: 'emulator-5554',
        platform: 'ANDROID',
        version: '14',
        name: 'Pixel 6',
        status: 'FREE',
      };
      const payload: RegisterPayload = {
        nodeId: 'node-1',
        host: 'localhost',
        port: 4724,
        devices: [device],
      };
      expect(payload.devices).to.have.length(1);
      expect(payload.devices[0].platform).to.equal('ANDROID');
    });
  });
});
