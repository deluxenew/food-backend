import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextData {
  requestId: string;
  /** Резолв-тенант (заполняется tenant-resolution.middleware). */
  tenant?: {
    id: string;
    slug: string;
    schemaName: string;
    plan: string;
    status: string;
  };
  /** Аутентифицированный пользователь (заполняется JwtAuthGuard). */
  user?: {
    id: string;
    role: string;
    tenantId: string | null;
    email: string | null;
  };
}

const storage = new AsyncLocalStorage<RequestContextData>();

export const requestContext = {
  run<T>(data: RequestContextData, fn: () => T): T {
    return storage.run(data, fn);
  },
  get(): RequestContextData | undefined {
    return storage.getStore();
  },
  requestId(): string | undefined {
    return storage.getStore()?.requestId;
  },
  tenant(): RequestContextData['tenant'] | undefined {
    return storage.getStore()?.tenant;
  },
  user(): RequestContextData['user'] | undefined {
    return storage.getStore()?.user;
  },
  setTenant(tenant: RequestContextData['tenant']): void {
    const ctx = storage.getStore();
    if (ctx) ctx.tenant = tenant;
  },
  setUser(user: RequestContextData['user']): void {
    const ctx = storage.getStore();
    if (ctx) ctx.user = user;
  },
};