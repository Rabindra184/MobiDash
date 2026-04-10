// TODO(P3-Task11): replace with logcat + syslog capture + batched transmission.
import type { ProcessRegistry } from '@xenon/core';

interface DeviceLogServiceDeps {
  processRegistry: ProcessRegistry;
}

export class DeviceLogService {
  constructor(private readonly deps: DeviceLogServiceDeps) {}

  startCapture(_udid: string, _platform: 'android' | 'ios'): void {
    // no-op stub
  }

  stopAll(): void {
    // no-op stub
  }

  flush(): Array<{ udid: string; message: string; timestamp: number }> {
    return [];
  }
}
