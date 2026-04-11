export type StreamStatusValue = 'starting' | 'running' | 'stopped' | 'error';
export type StreamStatus = StreamStatusValue;

export interface StreamSession {
  udid: string;
  mjpegPort: number;
  status: StreamStatusValue;
  lastViewerAt: number;
  viewerCount: number;
  latestFrame?: Buffer;
  latestFrameTimestamp?: number;
}

export interface AndroidStreamSession extends StreamSession {
  server: import('http').Server | null;
}

export interface IOSStreamSession extends StreamSession {
  wdaPort: number;
  wdaProcessPid?: number;
  forwardWDAPid?: number;
  forwardMJPEGPid?: number;
  tunnelPid?: number;
  sessionId?: string;
  lastError?: string;
  startedAt?: Date;
  screenWidth?: number;
  screenHeight?: number;
}

export interface StreamStartResult {
  mjpegPort: number;
  wdaPort?: number;
  streamUrl: string;
}

export interface StreamStatusResponse {
  udid: string;
  status: StreamStatusValue;
  mjpegPort?: number;
  wdaPort?: number;
  startedAt?: string;
  lastError?: string;
}
