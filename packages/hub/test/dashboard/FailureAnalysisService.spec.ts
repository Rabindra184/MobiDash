import { expect } from 'chai';
import sinon from 'sinon';
import {
  FailureAnalysisService,
  ERROR_PATTERNS,
} from '../../src/dashboard/FailureAnalysisService';

describe('FailureAnalysisService', () => {
  let service: FailureAnalysisService;
  let mockPrisma: any;
  let mockAIService: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findUnique: sinon.stub(),
        update: sinon.stub(),
      },
      sessionLog: {
        findMany: sinon.stub().resolves([]),
      },
      log: {
        findMany: sinon.stub().resolves([]),
      },
    };
    mockAIService = {
      isEnabled: sinon.stub().returns(false),
      analyzeFailure: sinon.stub().resolves('AI analysis result'),
    };
    service = new FailureAnalysisService(mockPrisma, mockAIService);
  });

  describe('Pattern matching', () => {
    it('should identify ELEMENT_NOT_FOUND from failure reason', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'NoSuchElementError: unable to find an element',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('ELEMENT_NOT_FOUND');
    });

    it('should identify TIMEOUT from logs', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: '',
        SessionLog: [{ title: 'findElement', response: 'TimeoutException after 30s' }],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('TIMEOUT');
    });

    it('should identify APP_CRASH', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'The application has crashed',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('APP_CRASH');
    });

    it('should identify WDA_FAILURE', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'Unable to connect to WDA on real device',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('WDA_FAILURE');
    });

    it('should fall back to UNKNOWN for unrecognized errors', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'Something bizarre happened',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('UNKNOWN');
    });
  });

  describe('AI analysis', () => {
    it('should call AI service when enabled', async () => {
      mockAIService.isEnabled.returns(true);
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'NoSuchElementError',
        SessionLog: [{ title: 'click', response: 'element not found', screenshot: null }],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      expect(mockAIService.analyzeFailure.calledOnce).to.be.true;
      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.aiAnalysis).to.equal('AI analysis result');
    });

    it('should skip AI analysis when service is disabled', async () => {
      mockAIService.isEnabled.returns(false);
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'timeout',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      expect(mockAIService.analyzeFailure.called).to.be.false;
      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.aiAnalysis).to.be.null;
    });

    it('should gracefully handle AI service errors', async () => {
      mockAIService.isEnabled.returns(true);
      mockAIService.analyzeFailure.rejects(new Error('API rate limit'));
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'timeout',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      // Should not throw
      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failureCategory).to.equal('TIMEOUT');
      expect(updateArgs.data.aiAnalysis).to.be.null;
    });
  });

  it('should be a no-op for non-existent sessions', async () => {
    mockPrisma.session.findUnique.resolves(null);
    await service.analyzeSessionFailure('non-existent');
    expect(mockPrisma.session.update.called).to.be.false;
  });
});

// Keep ERROR_PATTERNS referenced so the named import is validated at compile time.
void ERROR_PATTERNS;
