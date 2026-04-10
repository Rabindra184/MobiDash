import { NodeStatus } from '../enums';
import { IDevice }    from './IDevice';

export interface INode {
  id:            string;
  host:          string;
  port:          number;
  status:        NodeStatus;
  lastHeartbeat: Date;
  connectedAt:   Date;
  devices:       IDevice[];
}
