// TODO(P3-Task9): replace with FFmpeg fMP4 recording pipeline.
import type { ProcessRegistry } from '@xenon/core';

interface VideoPipelineServiceDeps {
  processRegistry: ProcessRegistry;
}

export class VideoPipelineService {
  constructor(private readonly deps: VideoPipelineServiceDeps) {}

  startRecording(_opts: { sessionId: string; udid: string }): void {
    // no-op stub
  }

  stopRecording(_sessionId: string): void {
    // no-op stub
  }

  async cleanup(): Promise<void> {
    // no-op stub
  }
}
