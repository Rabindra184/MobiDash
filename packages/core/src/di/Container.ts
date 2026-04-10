/**
 * Lightweight DI container replacing TypeDI's @Service() / Container.get() pattern.
 */
export class SimpleContainer {
  private instances: Map<string, any> = new Map();
  private factories: Map<string, () => any> = new Map();

  register<T>(key: string, instance: T): void {
    this.instances.set(key, instance);
    this.factories.delete(key);
  }

  registerFactory<T>(key: string, factory: () => T): void {
    this.factories.set(key, factory);
    this.instances.delete(key);
  }

  get<T>(key: string): T {
    if (this.instances.has(key)) {
      return this.instances.get(key) as T;
    }
    const factory = this.factories.get(key);
    if (factory) {
      const instance = factory();
      this.instances.set(key, instance);
      this.factories.delete(key);
      return instance as T;
    }
    throw new Error(`SimpleContainer: "${key}" is not registered. Call register() or registerFactory() first.`);
  }

  has(key: string): boolean {
    return this.instances.has(key) || this.factories.has(key);
  }

  reset(): void {
    this.instances.clear();
    this.factories.clear();
  }
}
