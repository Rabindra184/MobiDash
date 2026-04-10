import { expect } from 'chai';
import { createLogger, redactSecrets } from '../src/logger';

describe('Logger', () => {
  describe('redactSecrets', () => {
    it('should redact Authorization header values', () => {
      const input  = 'Authorization: Bearer my-secret-token-abc';
      const result = redactSecrets(input);
      expect(result).to.include('[REDACTED]');
      expect(result).not.to.include('my-secret-token-abc');
    });

    it('should redact XENON_NODE_TOKEN values', () => {
      const input  = 'XENON_NODE_TOKEN=super-secret-value';
      const result = redactSecrets(input);
      expect(result).not.to.include('super-secret-value');
    });

    it('should redact XENON_API_KEY values', () => {
      const input  = '{"XENON_API_KEY": "sk-12345678"}';
      const result = redactSecrets(input);
      expect(result).not.to.include('sk-12345678');
    });

    it('should leave non-secret strings unchanged', () => {
      const input  = 'Starting device discovery for Android';
      const result = redactSecrets(input);
      expect(result).to.equal(input);
    });
  });

  describe('createLogger', () => {
    it('should create a logger with a scope', () => {
      const logger = createLogger('TestScope');
      expect(logger).to.have.property('info');
      expect(logger).to.have.property('error');
      expect(logger).to.have.property('debug');
      expect(logger).to.have.property('warn');
    });
  });
});
