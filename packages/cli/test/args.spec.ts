import { expect } from 'chai';
import { chmodSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UsageError, parseArgs, parseCapability, parseDuration } from '../src/args';
import { COMMANDS } from '../src/commands';
import { resolveConfig } from '../src/config';

const args = (argv: string[], flags = {}) => parseArgs(argv, flags);

describe('xenon arguments', () => {
  it('reads positionals, values, repeats and switches, with = or a space', () => {
    const a = parseArgs(['sessions', 'start', '--udid', 'a', '--udid=b', '--ttl=10m', '--json'], {
      udid: 'list',
      ttl: 'string',
    });
    expect(a.positionals).to.deep.equal(['sessions', 'start']);
    expect(a.lists.udid).to.deep.equal(['a', 'b']);
    expect(a.strings.ttl).to.equal('10m');
    expect(a.booleans.json).to.equal(true);
  });

  it('refuses an option the command does not take, a missing value and a repeat', () => {
    expect(() => args(['--nope'])).to.throw(UsageError, 'unknown option --nope');
    expect(() => args(['--hub'])).to.throw(UsageError, 'needs a value');
    expect(() => args(['--hub', 'a', '--hub', 'b'])).to.throw(UsageError, 'twice');
    expect(() => args(['--json=yes'])).to.throw(UsageError, 'takes no value');
    expect(() => args(['-x'])).to.throw(UsageError, 'unknown option -x');
  });

  it('refuses a key on the command line without repeating it', () => {
    for (const argv of [['--api-key', 'xk_secret'], ['--api-key=xk_secret'], ['--key=xk_secret']]) {
      let message = '';
      try {
        args(argv);
      } catch (err: any) {
        message = err.message;
      }
      expect(message).to.contain('XENON_API_KEY');
      expect(message).to.not.contain('xk_secret');
    }
  });

  it('reads lengths of time only with a unit', () => {
    expect(parseDuration('90s', '--ttl')).to.equal(90_000);
    expect(parseDuration('10m', '--ttl')).to.equal(600_000);
    expect(parseDuration('2h', '--ttl')).to.equal(7_200_000);
    expect(parseDuration('1500ms', '--ttl')).to.equal(1500);
    expect(() => parseDuration('10', '--ttl')).to.throw(UsageError);
    expect(() => parseDuration('0s', '--ttl')).to.throw(UsageError);
    expect(() => parseDuration('soon', '--ttl')).to.throw(UsageError);
  });

  it('takes a capability value as JSON when it is JSON, as text otherwise', () => {
    expect(parseCapability('xenon:record=true')).to.deep.equal(['xenon:record', true]);
    expect(parseCapability('xenon:tags=["a","b"]')).to.deep.equal(['xenon:tags', ['a', 'b']]);
    expect(parseCapability('appium:app=/tmp/a=b.apk')).to.deep.equal([
      'appium:app',
      '/tmp/a=b.apk',
    ]);
    expect(() => parseCapability('novalue')).to.throw(UsageError);
  });

  it('gives a flag one meaning across commands, so the command can be found first', () => {
    const kinds = new Map<string, string>();
    for (const c of COMMANDS) {
      for (const [name, kind] of Object.entries(c.flags)) {
        expect(kinds.get(name) ?? kind, `--${name} in ${c.name}`).to.equal(kind);
        kinds.set(name, kind);
      }
    }
  });
});

describe('xenon configuration', () => {
  const none = args([]);

  it('takes the Hub from --hub before XENON_HUB_URL, and the key from the environment', () => {
    const c = resolveConfig(args(['--hub', 'https://a.example/']), {
      XENON_HUB_URL: 'https://b.example',
      XENON_API_KEY: ' xk_1 ',
    });
    expect(c).to.deep.equal({ hub: 'https://a.example', apiKey: 'xk_1' });
  });

  it('needs a Hub and a key', () => {
    expect(() => resolveConfig(none, { XENON_API_KEY: 'k' })).to.throw(UsageError, 'Hub address');
    expect(() => resolveConfig(none, { XENON_HUB_URL: 'https://h' })).to.throw(
      UsageError,
      'API key',
    );
  });

  it('refuses a Hub address carrying a credential, a query or a path, without echoing it', () => {
    for (const hub of [
      'https://user:hunter2secret@hub.example',
      'https://hub.example/?apiKey=hunter2secret',
      'https://hub.example/xenon/hunter2secret',
      'ftp://hub.example',
      'hub.example',
    ]) {
      let message = '';
      try {
        resolveConfig(none, { XENON_HUB_URL: hub, XENON_API_KEY: 'k' });
      } catch (err: any) {
        message = err.message;
      }
      expect(message, hub).to.not.equal('');
      expect(message).to.not.contain('hunter2secret');
    }
  });

  it('warns when the key would cross the network over plain HTTP, not for this machine', () => {
    const env = { XENON_API_KEY: 'k' };
    expect(
      resolveConfig(none, { ...env, XENON_HUB_URL: 'http://hub.example:4723' }).warning,
    ).to.match(/plain HTTP/);
    expect(
      resolveConfig(none, { ...env, XENON_HUB_URL: 'http://localhost:4723' }).warning,
    ).to.equal(undefined);
    expect(resolveConfig(none, { ...env, XENON_HUB_URL: 'https://hub.example' }).warning).to.equal(
      undefined,
    );
  });

  it('reads a key file only its owner can read', function () {
    if (process.platform === 'win32') this.skip();
    const dir = mkdtempSync(join(tmpdir(), 'xenon-cli-'));
    const file = join(dir, 'key');
    writeFileSync(file, 'xk_from_file\n', { mode: 0o600 });
    const env = { XENON_HUB_URL: 'https://h', XENON_API_KEY: 'xk_env' };
    expect(resolveConfig(args(['--api-key-file', file]), env).apiKey).to.equal('xk_from_file');
    expect(resolveConfig(none, { ...env, XENON_API_KEY_FILE: file }).apiKey).to.equal(
      'xk_from_file',
    );
    chmodSync(file, 0o644);
    expect(() => resolveConfig(args(['--api-key-file', file]), env)).to.throw(
      UsageError,
      'chmod 600',
    );
    expect(() => resolveConfig(args(['--api-key-file', join(dir, 'missing')]), env)).to.throw(
      UsageError,
      'cannot read',
    );
  });
});
