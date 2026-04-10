import AsyncLock from 'async-lock';

export class DeviceLockManager {
  private lock: AsyncLock;

  constructor() {
    this.lock = new AsyncLock();
  }

  public async acquire<T>(udid: string, fn: () => Promise<T>): Promise<T> {
    return await this.lock.acquire(udid, fn);
  }

  public isLocked(udid: string): boolean {
    return this.lock.isBusy(udid);
  }
}
