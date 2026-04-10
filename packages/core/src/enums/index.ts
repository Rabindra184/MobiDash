export enum Platform {
  ANDROID = 'ANDROID',
  IOS     = 'IOS',
}

export enum DeviceStatus {
  FREE     = 'FREE',
  BUSY     = 'BUSY',
  OFFLINE  = 'OFFLINE',
  BLOCKED  = 'BLOCKED',
}

export enum SessionStatus {
  PENDING   = 'PENDING',
  ALLOCATED = 'ALLOCATED',
  RUNNING   = 'RUNNING',
  PASSED    = 'PASSED',
  FAILED    = 'FAILED',
}

export enum NodeStatus {
  ONLINE  = 'ONLINE',
  OFFLINE = 'OFFLINE',
  DEAD    = 'DEAD',
}
