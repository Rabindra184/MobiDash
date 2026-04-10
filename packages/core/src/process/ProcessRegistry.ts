import type { ChildProcess } from 'child_process';

export class ProcessRegistry {
  private readonly procs: Map<string, ChildProcess> = new Map();

  register(id: string, proc: ChildProcess): void {
    this.procs.set(id, proc);
    proc.on('exit', () => { this.procs.delete(id); });
  }

  kill(id: string): void {
    const proc = this.procs.get(id);
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
    }
    this.procs.delete(id);
  }

  killAll(): void {
    for (const [, proc] of this.procs) {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    }
    this.procs.clear();
  }

  size(): number {
    return this.procs.size;
  }
}
