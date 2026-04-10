import { PrismaClient } from '@prisma/client';

let client: PrismaClient | null = null;

export function getDbClient(): PrismaClient {
  if (!client) {
    client = new PrismaClient({
      log: process.env.XENON_DB_LOG === 'true'
        ? ['query', 'info', 'warn', 'error']
        : ['warn', 'error'],
    });
  }
  return client;
}

export async function disconnectDb(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = null;
  }
}
