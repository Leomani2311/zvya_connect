import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../generated/client/client.js";

/**
 * Who the current database work is for. PostgreSQL row-level security policies (see the
 * `row_level_security` migration) read these values, so a query that forgets its
 * `organisationId` filter still cannot see or write another organisation's rows.
 *
 * - `organisationId`: the tenant. Rows of other organisations are invisible and cannot be written.
 * - `userId`: the signed-in user. Lets them see their own memberships (and those organisations) in any tenant.
 * - `system`: deliberate cross-tenant work (sign-up, API-key lookup, provider webhooks, seeding). Bypasses the policies.
 *
 * With no context at all, every tenant-owned table reads as empty and rejects writes.
 */
export type DbContext = { organisationId?: string; userId?: string; system?: boolean };

// Kept on globalThis like the client below, so a second copy of this module (dev reloads) shares it.
const globalForContext = globalThis as unknown as { zyvaDbContext?: AsyncLocalStorage<DbContext> };
const storage = (globalForContext.zyvaDbContext ??= new AsyncLocalStorage<DbContext>());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` (and everything it awaits or starts) with this database context.
 * Prisma queries are lazy: they start only when awaited. A returned query is therefore started
 * here, inside the context, rather than by whoever awaits the result.
 */
export function runWithDbContext<T>(context: DbContext, fn: () => T | PromiseLike<T>): Promise<T> {
  return storage.run({ ...context }, () => {
    try {
      const result = fn();
      return Promise.resolve(isThenable(result) ? result.then((value) => value) : result);
    } catch (error) {
      return Promise.reject(error);
    }
  });
}
const isThenable = <T>(value: T | PromiseLike<T>): value is PromiseLike<T> =>
  typeof (value as PromiseLike<T> | null)?.then === "function";
/** Runs `fn` scoped to one organisation. */
export const runForTenant = <T>(organisationId: string, fn: () => T | PromiseLike<T>) => runWithDbContext({ organisationId }, fn);
/** Runs `fn` across all organisations. Use only for work that is cross-tenant by nature, and say why at the call site. */
export const runAsSystem = <T>(fn: () => T | PromiseLike<T>) => runWithDbContext({ system: true }, fn);
export const currentDbContext = (): Readonly<DbContext> | undefined => storage.getStore();

/**
 * Narrows the context of the current request (opened by `runWithDbContext`), e.g. once a guard
 * has authenticated the user or checked their membership. Applies to queries started afterwards.
 */
export function setDbContext(patch: DbContext) {
  const store = storage.getStore();
  if (!store) throw new Error("No database context is open: wrap the work in runWithDbContext()");
  Object.assign(store, patch);
}

function settingsFor(context: DbContext | undefined) {
  const organisationId = context?.organisationId ?? "";
  const userId = context?.userId ?? "";
  if ((organisationId && !UUID.test(organisationId)) || (userId && !UUID.test(userId))) {
    throw new Error("Database context ids must be UUIDs");
  }
  return [organisationId, userId, context?.system ? "on" : "off"] as const;
}

const appliedSettings = new WeakMap<pg.PoolClient, string>();

/**
 * A pg pool that applies the caller's DbContext to each connection as it is checked out, before
 * Prisma runs anything on it. A transaction holds one connection, so the context is fixed for
 * the whole transaction. The settings are skipped when the connection already has them.
 */
function createTenantAwarePool(connectionString: string | undefined) {
  const pool = new pg.Pool({ connectionString });
  const checkout = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;

  async function connectFor(context: DbContext | undefined) {
    const settings = settingsFor(context);
    const client = await checkout();
    const key = settings.join("|");
    if (appliedSettings.get(client) === key) return client;
    try {
      await client.query(
        "SELECT set_config('app.organisation_id', $1, false), set_config('app.user_id', $2, false), set_config('app.rls_bypass', $3, false)",
        [...settings],
      );
      appliedSettings.set(client, key);
      return client;
    } catch (error) {
      client.release(error as Error);
      throw error;
    }
  }

  // pg-pool's own query() checks out through this.connect(callback), so both styles are handled.
  pool.connect = function connect(callback?: (err: Error | undefined, client?: pg.PoolClient, done?: (release?: unknown) => void) => void) {
    // Read the context synchronously, while still inside the caller's async chain.
    const connection = connectFor(storage.getStore());
    if (!callback) return connection;
    connection.then(
      (client) => callback(undefined, client, (release?: unknown) => client.release(release as Error | boolean | undefined)),
      (error: Error) => callback(error),
    );
    return undefined;
  } as typeof pool.connect;
  return pool;
}

type DataLoaderRequest = { transaction?: unknown; [key: string]: unknown };
type PrismaDataLoader = {
  request: (request: DataLoaderRequest) => Promise<unknown>;
  options: {
    batchBy: (request: DataLoaderRequest) => string | undefined;
    singleLoader: (request: DataLoaderRequest) => Promise<unknown>;
    batchLoader: (requests: DataLoaderRequest[]) => Promise<unknown>;
  };
};
const requestContext = Symbol("zyvaDbContext");

/**
 * Prisma collects findUnique calls (and batch $transaction([...]) calls) made in the same tick
 * and runs them together on the next tick, in the async context of whichever caller came first.
 * Two concurrent requests from different organisations could then share one query and one context.
 * Outside transactions, run each findUnique on its own in its caller's context; for transactions,
 * run the batch in the context of the request that started it.
 */
function keepRequestContextThroughBatching(client: PrismaClient) {
  const loader = (client as unknown as { _requestHandler?: { dataloader?: PrismaDataLoader } })._requestHandler?.dataloader;
  const options = loader?.options;
  if (!loader || typeof loader.request !== "function" || typeof options?.batchBy !== "function"
    || typeof options.singleLoader !== "function" || typeof options.batchLoader !== "function") {
    throw new Error("Unsupported Prisma Client internals: row-level security context could leak between requests. Review keepRequestContextThroughBatching() before upgrading Prisma.");
  }
  const { batchBy, singleLoader, batchLoader } = options;
  const request = loader.request.bind(loader);
  type Tagged = DataLoaderRequest & { [requestContext]?: DbContext };
  const inContextOf = <T>(req: Tagged | undefined, fn: () => T) => storage.run(req?.[requestContext] as DbContext, fn);
  loader.request = (req: Tagged) => { req[requestContext] = storage.getStore(); return request(req); };
  options.batchBy = (req) => (req.transaction ? batchBy(req) : undefined);
  options.singleLoader = (req: Tagged) => inContextOf(req, () => singleLoader(req));
  options.batchLoader = (reqs: Tagged[]) => inContextOf(reqs[0], () => batchLoader(reqs));
}

function createClient() {
  // Same pg runtime as the adapter (it checks `instanceof pg.Pool`); only the @types/pg versions differ.
  const pool = createTenantAwarePool(process.env.DATABASE_URL) as unknown as ConstructorParameters<typeof PrismaPg>[0];
  const client = new PrismaClient({ adapter: new PrismaPg(pool) });
  keepRequestContextThroughBatching(client);
  return client;
}

const globalForPrisma = globalThis as unknown as { zyvaPrisma?: PrismaClient };

export const prisma = globalForPrisma.zyvaPrisma ?? createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.zyvaPrisma = prisma;

/**
 * Row-level security is ignored for superusers and roles with BYPASSRLS. Returns a problem
 * description when the configured database role would not be held to the tenant policies.
 */
export async function rowLevelSecurityProblem(): Promise<string | null> {
  const [role] = await runAsSystem(() => prisma.$queryRaw<Array<{ name: string; rolsuper: boolean; rolbypassrls: boolean }>>`
    SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
  if (!role) return "Could not read the database role";
  if (role.rolsuper || role.rolbypassrls) {
    return `Database role "${role.name}" is a superuser or has BYPASSRLS, so tenant row-level security is not enforced. Connect as a role without these attributes (see docs/DEVELOPMENT.md).`;
  }
  const [policies] = await runAsSystem(() => prisma.$queryRaw<Array<{ missing: bigint }>>`
    SELECT count(*) AS missing FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname = 'Customer' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
  if (Number(policies?.missing ?? 0) > 0) return "Row-level security is not enabled: run the database migrations (pnpm db:migrate)";
  return null;
}

export * from "../generated/client/client.js";
