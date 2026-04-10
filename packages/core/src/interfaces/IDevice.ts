import { DeviceStatus, Platform } from '../enums';

export interface IDevice {
  id:         string;
  udid:       string;
  nodeId:     string;
  platform:   Platform;
  version:    string;
  name:       string;
  status:     DeviceStatus;
  lastUsedAt: Date | null;
}
