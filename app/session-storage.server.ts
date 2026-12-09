import type { PrismaClient } from "@prisma/client";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";

type Inner = PrismaSessionStorage<PrismaClient>;
type Session = Parameters<Inner["storeSession"]>[0];

/**
 * PrismaSessionStorage checks for its table once, at startup. On a serverless cold start
 * the database can still be waking up: that check then fails, its rejected promise goes
 * unhandled (which ends the Node process) and every later request fails until a restart.
 *
 * This wrapper marks that startup check as handled and, when storage is not ready,
 * checks the table again and retries the call once.
 */
export class ResilientPrismaSessionStorage {
  private inner: Inner;

  constructor(prisma: PrismaClient) {
    this.inner = new PrismaSessionStorage(prisma, { connectionRetries: 3, connectionRetryIntervalMs: 2000 });
    (this.inner as unknown as { ready: Promise<boolean> }).ready.catch(() => false);
  }

  private async run<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      const name = error instanceof Error ? error.name + " " + error.message : "";
      if (!/not ready|does not exist|MissingSession/i.test(name)) throw error;
      if (!(await this.inner.isReady())) throw error;
      return call();
    }
  }

  isReady() {
    return this.inner.isReady();
  }
  storeSession(session: Session) {
    return this.run(() => this.inner.storeSession(session));
  }
  loadSession(id: string) {
    return this.run(() => this.inner.loadSession(id));
  }
  deleteSession(id: string) {
    return this.run(() => this.inner.deleteSession(id));
  }
  deleteSessions(ids: string[]) {
    return this.run(() => this.inner.deleteSessions(ids));
  }
  findSessionsByShop(shop: string) {
    return this.run(() => this.inner.findSessionsByShop(shop));
  }
}
