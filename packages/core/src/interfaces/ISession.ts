import { SessionStatus } from '../enums';

export interface ISession {
  id:           string;
  nodeId:       string;
  deviceId:     string;
  status:       SessionStatus;
  capabilities: Record<string, unknown>;
  appiumUrl:    string | null;
  failReason:   string | null;
  createdAt:    Date;
  startedAt:    Date | null;
  endedAt:      Date | null;
}
