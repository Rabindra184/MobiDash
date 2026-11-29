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

// Logger
export { createLogger, redactSecrets } from './logger';

// Database
export { getDbClient, disconnectDb } from './db';

// Telemetry
export { initTelemetry, shutdownTelemetry } from './telemetry';
export type { TelemetryOptions } from './telemetry';
