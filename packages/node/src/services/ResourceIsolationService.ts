// Ported from xenon/src/services/ResourceIsolationService.ts — no TypeDI.
//
// Wraps spawned subprocesses (adb, ffmpeg, etc.) with OS priority primitives
// so heavy I/O workloads don't starve latency-sensitive sessions. Noisy
// neighbour mitigation for dense device farms.

import os from 'os';

export type IsolationProfile = 'Economy' | 'Performance' | 'Guaranteed';

export class ResourceIsolationService {
  private readonly isMac: boolean;
  private readonly isLinux: boolean;

  constructor() {
    this.isMac = os.platform() === 'darwin';
    this.isLinux = os.platform() === 'linux';
  }

  /**
   * Wraps `spawn(command, args)` with a priority prefix. Returns the original
   * pair unchanged when the host OS has no matching primitive.
   */
  wrapSpawn(
    command: string,
    args: string[],
    profile: IsolationProfile,
  ): { command: string; args: string[] } {
    if (profile === 'Performance') return { command, args };

    if (this.isMac) {
      if (profile === 'Economy')
        return { command: 'taskpolicy', args: ['-c', 'background', command, ...args] };
      if (profile === 'Guaranteed')
        return { command: 'nice', args: ['-n', '-5', command, ...args] };
    }
    if (this.isLinux) {
      if (profile === 'Economy') return { command: 'nice', args: ['-n', '19', command, ...args] };
      if (profile === 'Guaranteed')
        return { command: 'nice', args: ['-n', '-10', command, ...args] };
    }
    return { command, args };
  }

  /**
   * Shell-form wrapper (e.g. for `exec` strings). Prefer wrapSpawn for
   * security — shell-form is exposed for compatibility with tools that
   * serialise commands internally.
   */
  wrapCommand(command: string, profile: IsolationProfile): string {
    if (profile === 'Performance') return command;
    if (this.isMac) {
      if (profile === 'Economy') return `taskpolicy -c background ${command}`;
      if (profile === 'Guaranteed') return `nice -n -5 ${command}`;
    }
    if (this.isLinux) {
      if (profile === 'Economy') return `nice -n 19 ${command}`;
      if (profile === 'Guaranteed') return `nice -n -10 ${command}`;
    }
    return command;
  }

  /** Numeric nice-priority for libraries that support setting directly. */
  getPriority(profile: IsolationProfile): number {
    if (profile === 'Economy') return 19;
    if (profile === 'Guaranteed') return -10;
    return 0;
  }
}
