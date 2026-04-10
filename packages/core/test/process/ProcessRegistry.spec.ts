import { expect } from 'chai';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import { ProcessRegistry } from '../../src/process/ProcessRegistry';

function makeProc(pid = 1234): any {
  const emitter = new EventEmitter() as any;
  emitter.pid     = pid;
  emitter.killed  = false;
  emitter.kill    = sinon.stub().callsFake(() => { emitter.killed = true; });
  return emitter;
}

describe('ProcessRegistry', () => {
  let registry: ProcessRegistry;

  beforeEach(() => { registry = new ProcessRegistry(); });

  it('should start empty', () => {
    expect(registry.size()).to.equal(0);
  });

  it('should register a process and increase size', () => {
    registry.register('proc-1', makeProc());
    expect(registry.size()).to.equal(1);
  });

  it('should auto-remove a process when it exits', (done) => {
    const proc = makeProc();
    registry.register('proc-1', proc);
    proc.emit('exit', 0);
    setImmediate(() => {
      expect(registry.size()).to.equal(0);
      done();
    });
  });

  it('should kill a registered process by id', () => {
    const proc = makeProc();
    registry.register('proc-1', proc);
    registry.kill('proc-1');
    expect(proc.kill.calledOnce).to.be.true;
    expect(registry.size()).to.equal(0);
  });

  it('should not throw when killing an unknown id', () => {
    expect(() => registry.kill('nonexistent')).not.to.throw();
  });

  it('should kill all registered processes', () => {
    const proc1 = makeProc(1);
    const proc2 = makeProc(2);
    registry.register('a', proc1);
    registry.register('b', proc2);
    registry.killAll();
    expect(proc1.kill.calledOnce).to.be.true;
    expect(proc2.kill.calledOnce).to.be.true;
    expect(registry.size()).to.equal(0);
  });

  it('should not call kill on an already-killed process', () => {
    const proc = makeProc();
    proc.killed = true;
    registry.register('proc-1', proc);
    registry.killAll();
    expect(proc.kill.called).to.be.false;
  });
});
