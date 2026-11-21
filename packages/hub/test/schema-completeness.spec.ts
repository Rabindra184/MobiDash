import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

// Resolved relative to the hub package cwd (mocha runs from packages/hub).
// From packages/hub, the schema lives at ../core/prisma/schema.prisma.
describe('Prisma Schema Completeness', () => {
  const schemaPath = path.resolve(process.cwd(), '../core/prisma/schema.prisma');
  let schemaContent: string;

  before(() => {
    schemaContent = fs.readFileSync(schemaPath, 'utf-8');
  });

  const requiredModels = [
    'Build',
    'Session',
    'SessionLog',
    'Log',
    'Profiling',
    'App',
    'Device',
    'PendingSession',
    'CLIArgs',
    'WebhookConfig',
    'WebConfig',
    'LocatorEtalon',
    'Node',
    'DeviceLease',
    'SessionRequest',
    'Organization',
    'User',
    'Membership',
    'ServiceAccount',
    'ApiKey',
    'UserSession',
    'UserToken',
  ];

  for (const model of requiredModels) {
    it(`should contain model ${model}`, () => {
      expect(schemaContent).to.include(`model ${model} {`);
    });
  }

  const sessionFields = [
    'buildId',
    'name',
    'hasLiveVideo',
    'videoRecordingEnabled',
    'videoRecording',
    'isProfilingAvailable',
    'deviceInfo',
    'deviceUdid',
    'devicePlatform',
    'deviceVersion',
    'deviceName',
    'performanceTrace',
    'failureCategory',
    'aiAnalysis',
    'tags',
    'traceId',
  ];

  for (const field of sessionFields) {
    it(`Session model should contain field ${field}`, () => {
      const sessionMatch = schemaContent.match(/model Session \{[\s\S]*?\n\}/);
      expect(sessionMatch).to.not.be.null;
      expect(sessionMatch![0]).to.include(field);
    });
  }

  const deviceFields = [
    'dashboardLink',
    'totalSessionCount',
    'tags',
    'totalHealedCount',
    'thermalStatus',
    'batteryLevel',
    'reservedBy',
    'reservedUntil',
    'reservationReason',
    'lastCmdExecutedAt',
    'totalUtilizationTimeMs',
  ];

  for (const field of deviceFields) {
    it(`Device model should contain field ${field}`, () => {
      const deviceMatch = schemaContent.match(/model Device \{[\s\S]*?\n\}/);
      expect(deviceMatch).to.not.be.null;
      expect(deviceMatch![0]).to.include(field);
    });
  }
});
