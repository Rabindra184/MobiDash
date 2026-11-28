import type { DeviceInfo } from '@xenon/core';

export interface NodeRecord {
  nodeId:        string;
  host:          string;
  port:          number;
  socketId:      string;
  lastHeartbeat: number;
  connectedAt:   number;
  devices:       DeviceInfo[];
  isDead:        boolean;
}
