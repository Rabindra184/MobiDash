import { expect } from 'chai';
import { SimpleContainer } from '../../src/di/Container';

class LoggerService {
  log(msg: string) { return `[LOG] ${msg}`; }
}

class DatabaseService {
  private name: string;
  constructor(name: string) { this.name = name; }
  getName() { return this.name; }
}

class UserService {
  public logger: LoggerService;
  public db: DatabaseService;
  constructor(logger: LoggerService, db: DatabaseService) {
    this.logger = logger;
    this.db = db;
  }
}

describe('SimpleContainer', () => {
  let container: SimpleContainer;

  beforeEach(() => {
    container = new SimpleContainer();
  });

  it('should register and resolve a singleton instance', () => {
    const logger = new LoggerService();
    container.register('logger', logger);
    const resolved = container.get<LoggerService>('logger');
    expect(resolved).to.equal(logger);
    expect(resolved.log('test')).to.equal('[LOG] test');
  });

  it('should register a factory function and resolve lazily', () => {
    let callCount = 0;
    container.registerFactory('db', () => {
      callCount++;
      return new DatabaseService('xenon');
    });
    expect(callCount).to.equal(0);
    const db = container.get<DatabaseService>('db');
    expect(db.getName()).to.equal('xenon');
    expect(callCount).to.equal(1);
    const db2 = container.get<DatabaseService>('db');
    expect(db2).to.equal(db);
    expect(callCount).to.equal(1);
  });

  it('should throw when resolving an unregistered key', () => {
    expect(() => container.get('missing')).to.throw(/not registered/);
  });

  it('should allow overriding registrations (useful for tests)', () => {
    container.register('logger', new LoggerService());
    const mockLogger = { log: () => 'mock' } as any;
    container.register('logger', mockLogger);
    expect(container.get('logger')).to.equal(mockLogger);
  });

  it('should support has() to check registration', () => {
    expect(container.has('logger')).to.be.false;
    container.register('logger', new LoggerService());
    expect(container.has('logger')).to.be.true;
  });

  it('should support reset() to clear all registrations', () => {
    container.register('logger', new LoggerService());
    container.reset();
    expect(container.has('logger')).to.be.false;
  });
});
