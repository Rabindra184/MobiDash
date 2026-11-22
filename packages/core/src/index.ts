// Events
export * from './events';

// Enums
export * from './enums';

// Device lifecycle
export {
  DeviceState,
  DeviceEvent,
  InvalidDeviceTransitionError,
  canTransition,
  transition,
  OWNED_STATES,
  LEASABLE_STATES,
  ConnectionState,
  ConnectionEvent,
  connectionTransition,
  reportedConnectionEvent,
  isLeasable,
} from './device/DeviceStateMachine';

// Hub <-> Node protocol v1
export * as nodeProtocol from './protocol';

// Interfaces
export type { IDevice } from './interfaces/IDevice';
export type { ISession } from './interfaces/ISession';
export type { INode } from './interfaces/INode';
export type { IDeviceManager } from './interfaces/IDeviceManager';

// Healing types
export { HealingTier } from './healing/types';
export type { HealedElement, HealingContext, HealingProvider } from './healing/types';

// Logger
export { createLogger, redactSecrets } from './logger';

// Process management
export { ProcessRegistry } from './process/ProcessRegistry';

// Device managers
export { AndroidDeviceManager, withDeviceTimeout } from './device-managers/AndroidDeviceManager';
export { IOSDeviceManager } from './device-managers/IOSDeviceManager';
export { DeviceLockManager } from './device-managers/DeviceLockManager';

// Healing
export { HealingOrchestrator } from './healing/HealingOrchestrator';
export { ResilioTreeHealingProvider } from './healing/ResilioTreeHealingProvider';
export { HealedLocatorGenerator } from './healing/HealedLocatorGenerator';
export { FuzzyXmlHealingProvider } from './healing/FuzzyXmlHealingProvider';
export { OcrHealingProvider } from './healing/OcrHealingProvider';
export { VisualAiHealingProvider } from './healing/VisualAiHealingProvider';
export type { IAiService } from './healing/VisualAiHealingProvider';
export { LlmHealingProvider } from './healing/LlmHealingProvider';
export { HealEtalonService } from './healing/HealEtalonService';
export { PrismaHealEtalonStore } from './healing/PrismaHealEtalonStore';
export type { IHealEtalonStore } from './healing/HealEtalonService';

// AI service
export { AiService } from './ai/AiService';
export type { AiServiceConfig, AiProvider } from './ai/AiService';

// DI
export { SimpleContainer } from './di/Container';

// Database
export { getDbClient, disconnectDb } from './db';

// Control
export * from './types/control';
export * from './types/stream';
export { CONTROL_ENDPOINTS, CONTROL_BASE_PATH } from './constants/control-endpoints';

// Telemetry
export {
  initTelemetry,
  shutdownTelemetry,
  injectTraceContext,
  extractTraceContext,
  createLinkedSpan,
} from './telemetry';
export type { TelemetryOptions } from './telemetry';
