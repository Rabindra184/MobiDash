export interface TapRequest {
  x: number;
  y: number;
}

export interface SwipeRequest {
  x: number;
  y: number;
  endX: number;
  endY: number;
  duration?: number;
}

export interface TextRequest {
  text: string;
}

export interface KeyEventRequest {
  keyCode: string | number;
}

export interface TouchAndHoldRequest {
  x: number;
  y: number;
  duration?: number;
}

export interface ClipboardSetRequest {
  content: string;
}

export interface InstallAppRequest {
  appPath: string;
}

export interface UninstallAppRequest {
  bundleId: string;
}

export interface ShellRequest {
  command: string;
}

export interface ControlSuccessResponse {
  success: true;
  message?: string;
}

export interface ControlErrorResponse {
  error: string;
}

export interface ScreenshotResponse {
  screenshot: string;
}

export interface ClipboardResponse {
  content: string;
}

export interface ShellResponse {
  output?: string;
  error?: string;
}

export interface LogsResponse {
  logs: string;
}

export interface AppInfo {
  bundleId: string;
  name: string;
  version?: string;
}
