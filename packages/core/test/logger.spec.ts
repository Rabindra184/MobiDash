import { expect } from 'chai';
import { createLogger, redactSecrets } from '../src/logger';

describe('Logger', () => {
  describe('redactSecrets', () => {
    it('should redact Authorization header values', () => {
      const input = 'Authorization: Bearer my-secret-token-abc';
      const result = redactSecrets(input);
      expect(result).to.include('[REDACTED]');
      expect(result).not.to.include('my-secret-token-abc');
    });

    it('should redact XENON_NODE_TOKEN values', () => {
      const input = 'XENON_NODE_TOKEN=super-secret-value';
      const result = redactSecrets(input);
      expect(result).not.to.include('super-secret-value');
    });

    it('should redact XENON_API_KEY values', () => {
      const input = '{"XENON_API_KEY": "sk-12345678"}';
      const result = redactSecrets(input);
      expect(result).not.to.include('sk-12345678');
    });

    it('should leave non-secret strings unchanged', () => {
      const input = 'Starting device discovery for Android';
      const result = redactSecrets(input);
      expect(result).to.equal(input);
    });

    const cases: Array<[string, string, string]> = [
      [
        'a bare Authorization credential',
        'Authorization: rawtoken123',
        'Authorization: [REDACTED]',
      ],
      [
        'an Authorization Token credential',
        'Authorization: Token abc',
        'Authorization: Token [REDACTED]',
      ],
      ['a bare Bearer lab key', 'sent Bearer xk_abcdefghij123 ok', 'sent Bearer [REDACTED] ok'],
      ['a Basic credential', 'with Basic dXNlcjpwYXNzd29yZA== ok', 'with Basic [REDACTED] ok'],
      ['an API key', 'key xk_abcdefghij123456 made', 'key [REDACTED] made'],
      ['an enrollment token', 'enroll xne_abcdefghij123456', 'enroll [REDACTED]'],
      [
        'a WebDriver token',
        'url http://h/wd/hub xwd1.payload.signature',
        'url http://h/wd/hub [REDACTED]',
      ],
      [
        'a WebDriver command address',
        'DELETE http://h/wd/hub/direct/xwc1.AbCd_ef-gh12/session/1',
        'DELETE http://h/wd/hub/direct/[REDACTED]/session/1',
      ],
      ['a stream token', 'token xst1.payload.signature', 'token [REDACTED]'],
      ['an access-key header', 'x-xenon-access-key: abc123', 'x-xenon-access-key: [REDACTED]'],
      [
        'a JSON lease token',
        '{"leaseToken":"lt-1","n":"a"}',
        '{"leaseToken":"[REDACTED]","n":"a"}',
      ],
      ['a JSON password', '{"password": "hunter2"}', '{"password": "[REDACTED]"}'],
      ['a token= pair with no query', 'got token=abc&x=1', 'got token=[REDACTED]&x=1'],
      ['URL userinfo', 'db postgres://admin:pw@db:5432/x', 'db postgres://[REDACTED]@db:5432/x'],
      [
        'a share-link fragment',
        'open https://lab/xenon/#/watch/abc',
        'open https://lab/xenon/#[REDACTED]',
      ],
      ['a relative fragment', 'open /xenon/#/watch/abc', 'open /xenon/#[REDACTED]'],
      ['a JWT', 'jwt eyJhbGci.eyJzdWIi.c2lnbmF0dXJl', 'jwt [REDACTED]'],
      ['an email', 'invited a.b@example.com', 'invited [email]'],
      ['a phone number', 'call +44 7700 900123', 'call [phone]'],
      ['a card number', 'card 4111 1111 1111 1111', 'card [card]'],
    ];
    for (const [name, input, expected] of cases) {
      it(`redacts ${name}`, () => {
        expect(redactSecrets(input)).to.equal(expected);
      });
    }

    it('keeps issue numbers, ids and plain words', () => {
      const input = 'issue #12, device 1700000000000, stream token expired';
      expect(redactSecrets(input)).to.equal(input);
    });

    it('redacts long pathological lines in linear time', () => {
      const shapes = [
        'a',
        'a-',
        '1',
        '/a',
        'a:',
        'a.',
        '"a',
        '#/',
        'token',
        'xk_',
        '1 ',
        'a@',
        '?a',
      ];
      const started = Date.now();
      for (const shape of shapes)
        redactSecrets(shape.repeat(Math.floor((64 * 1024) / shape.length)));
      expect(Date.now() - started).to.be.below(1_000);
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
