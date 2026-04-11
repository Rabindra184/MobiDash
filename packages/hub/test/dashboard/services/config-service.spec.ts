import { expect } from 'chai';
import sinon from 'sinon';
import { WebConfigService, IWebConfig } from '../../../src/dashboard/services/config-service';

describe('WebConfigService', () => {
  let service: WebConfigService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      webConfig: {
        findMany: sinon.stub(),
        upsert: sinon.stub(),
      },
    };
    service = new WebConfigService(mockPrisma);
  });

  it('should return empty config when no records exist', async () => {
    mockPrisma.webConfig.findMany.resolves([]);
    const config = await service.getConfig();
    expect(config).to.deep.equal({});
  });

  it('should parse healthCheckIntervalMs as integer', async () => {
    mockPrisma.webConfig.findMany.resolves([
      { id: 'global', name: 'healthCheckIntervalMs', value: '5000' },
    ]);
    const config = await service.getConfig();
    expect(config.healthCheckIntervalMs).to.equal(5000);
  });

  it('should upsert config values on setConfig', async () => {
    mockPrisma.webConfig.upsert.resolves({});
    await service.setConfig({ healthCheckIntervalMs: 10000 });
    expect(mockPrisma.webConfig.upsert.calledOnce).to.be.true;
    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.update.value).to.equal('10000');
  });
});
