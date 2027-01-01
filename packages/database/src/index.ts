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

/** Name of the database role that cross-tenant work runs as, when role separation is set up. */
export const SYSTEM_ROLE = "zyva_system";

/**
 * A pg pool that applies the caller's DbContext to each connection as it is checked out, before
 * Prisma runs anything on it. A transaction holds one connection, so the context is fixed for
 * the whole transaction. The settings are skipped when the connection already has them.
 *
 * With `systemConnectionString` (DATABASE_SYSTEM_URL), system-context work is sent to a second
 * pool that logs in as the zyva_system role. Once role separation is on for the database
 * (sql/roles.sql), that is the only role the policies let through, and the runtime role is not a
 * member of it, so nothing running on the main pool, not even injected SQL, can switch the
 * policies off. Without it (local development, CI) the app.rls_bypass setting is used, which the
 * policies accept only while role separation is off.
 */
function createTenantAwarePool(connectionString: string | undefined, systemConnectionString: string | undefined) {
  const pool = new pg.Pool({ connectionString });
  const systemPool = systemConnectionString
    ? new pg.Pool({ connectionString: systemConnectionString, max: Number(process.env.DATABASE_SYSTEM_POOL_MAX ?? 5) })
    : null;
  const checkoutApp = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const checkoutSystem = systemPool ? systemPool.connect.bind(systemPool) as () => Promise<pg.PoolClient> : null;

  async function connectFor(context: DbContext | undefined) {
    const settings = settingsFor(context);
    const client = await (context?.system && checkoutSystem ? checkoutSystem() : checkoutApp());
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
  if (systemPool) {
    const endApp = pool.end.bind(pool) as () => Promise<void>;
    pool.end = function end(callback?: () => void) {
      const done = Promise.all([endApp(), systemPool.end()]).then(() => undefined);
      if (!callback) return done;
      void done.then(callback, callback);
      return undefined;
    } as typeof pool.end;
  }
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
  const pool = createTenantAwarePool(process.env.DATABASE_URL, process.env.DATABASE_SYSTEM_URL || undefined);
  const client = new PrismaClient({ adapter: new PrismaPg(pool as unknown as ConstructorParameters<typeof PrismaPg>[0]) });
  keepRequestContextThroughBatching(client);
  return { client, pool };
}

const globalForPrisma = globalThis as unknown as { zyvaPrisma?: PrismaClient; zyvaPool?: pg.Pool };

const created = globalForPrisma.zyvaPrisma && globalForPrisma.zyvaPool ? null : createClient();
export const prisma = globalForPrisma.zyvaPrisma ?? created!.client;
const pool = globalForPrisma.zyvaPool ?? created!.pool;

if (process.env.NODE_ENV !== "production") { globalForPrisma.zyvaPrisma = prisma; globalForPrisma.zyvaPool = pool; }

let closing: Promise<void> | null = null;
/**
 * Ends Prisma and both connection pools (runtime and zyva_system), waiting for queries in progress.
 * Called once on shutdown, after the HTTP server has stopped (apps/api/src/modules/core/lifecycle.ts).
 */
export function closeDatabase(): Promise<void> {
  closing ??= (async () => { await prisma.$disconnect(); await pool.end(); })();
  return closing;
}

/** True when a trivial query answers within timeoutMs (the readiness probe). Never throws. */
export async function pingDatabase(timeoutMs = 2000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); });
    await Promise.race([prisma.$queryRaw`SELECT 1`, timeout]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

type RoleFacts = { name: string; rolsuper: boolean; rolbypassrls: boolean; ownsTenantTables: number; canChangeEvidence: boolean; inSystemRole: boolean };

/** Facts about the role a pool connects as (the context decides which pool answers). */
const roleFacts = () => prisma.$queryRaw<RoleFacts[]>`
  SELECT current_user AS name, r.rolsuper, r.rolbypassrls,
    (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')) AS "ownsTenantTables",
    (SELECT bool_or(pg_catalog.has_table_privilege(current_user, format('%I.%I', current_schema(), t), p))
      FROM unnest(ARRAY['AuditLog', 'ConsentRecord', 'PlatformAuditLog', 'LoginEvent']) AS t, unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE']) AS p) AS "canChangeEvidence",
    (EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${SYSTEM_ROLE}) AND pg_catalog.pg_has_role(current_user, ${SYSTEM_ROLE}::name, 'MEMBER')) AS "inSystemRole"
  FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

/**
 * Checks that PostgreSQL will hold the API to the tenant policies. Returns one message per
 * problem (empty when all is well).
 *
 * Always checked: the runtime role is not a superuser and has no BYPASSRLS; every table with an
 * organisationId column, plus Organisation and Membership, has row-level security enabled and
 * forced with at least one policy; AuditLog and ConsentRecord have their append-only triggers;
 * if role separation is on for the database, system work connects as zyva_system
 * (DATABASE_SYSTEM_URL); the runtime role is never a member of zyva_system.
 *
 * `strict` (production) also requires: role separation on (sql/roles.sql and
 * DATABASE_SYSTEM_URL), and that neither the runtime nor the system role owns the tables or can
 * update, delete or truncate audit and consent records. See docs/DATABASE_ROLES.md.
 */
export async function rowLevelSecurityProblems({ strict = false }: { strict?: boolean } = {}): Promise<string[]> {
  const problems: string[] = [];
  const systemUrl = Boolean(process.env.DATABASE_SYSTEM_URL);
  const [app] = await runWithDbContext({}, roleFacts);
  if (!app) return ["Could not read the database role"];
  if (app.rolsuper || app.rolbypassrls) {
    problems.push(`Database role "${app.name}" is a superuser or has BYPASSRLS, so tenant row-level security is not enforced. Connect as a role without these attributes (see docs/DATABASE_ROLES.md).`);
  }
  try {
    const report = await runWithDbContext({}, () => prisma.$queryRaw<Array<{ problem: string }>>`SELECT problem FROM zyva_rls_report()`);
    problems.push(...report.map((r) => `Row-level security: ${r.problem}. Run the database migrations (pnpm db:migrate).`));
  } catch {
    problems.push("Row-level security self-check is missing: run the database migrations (pnpm db:migrate)");
  }
  // Role separation is switched on per database by the marker function that sql/roles.sql creates.
  const [{ separated } = { separated: false }] = await runWithDbContext({}, () =>
    prisma.$queryRaw<Array<{ separated: boolean }>>`SELECT to_regprocedure('zyva_role_separation()') IS NOT NULL AS separated`);
  if (app.inSystemRole) {
    problems.push(`Runtime role "${app.name}" is a member of ${SYSTEM_ROLE}, so any query could switch tenant isolation off. Revoke the membership (docs/DATABASE_ROLES.md).`);
  }
  if (separated && !systemUrl) {
    problems.push(`Role separation is on for this database, so cross-tenant work must connect as ${SYSTEM_ROLE}: set DATABASE_SYSTEM_URL (docs/DATABASE_ROLES.md).`);
  }
  if (systemUrl) {
    const [system] = await runAsSystem(roleFacts);
    if (!separated) problems.push(`DATABASE_SYSTEM_URL is set but role separation is not on for this database: run packages/database/sql/roles.sql (docs/DATABASE_ROLES.md).`);
    else if (system?.name !== SYSTEM_ROLE) problems.push(`DATABASE_SYSTEM_URL must connect as ${SYSTEM_ROLE}, not "${system?.name}".`);
    if (system && (system.rolsuper || system.rolbypassrls)) problems.push(`${SYSTEM_ROLE} must not be a superuser or have BYPASSRLS; the policies let it through by name.`);
    if (strict && system && system.ownsTenantTables > 0) problems.push(`${SYSTEM_ROLE} owns database tables; tables must belong to the migration role.`);
    if (strict && system?.canChangeEvidence) problems.push(`${SYSTEM_ROLE} can update, delete or truncate AuditLog or ConsentRecord; revoke those privileges.`);
  }
  if (strict) {
    if (!separated || !systemUrl) problems.push(`Production requires role separation: run packages/database/sql/roles.sql and set DATABASE_SYSTEM_URL (docs/DATABASE_ROLES.md).`);
    if (app.ownsTenantTables > 0) problems.push(`Runtime role "${app.name}" owns ${app.ownsTenantTables} tables; connect as a role that does not own the schema (docs/DATABASE_ROLES.md).`);
    if (app.canChangeEvidence) problems.push(`Runtime role "${app.name}" can update, delete or truncate AuditLog or ConsentRecord; revoke those privileges.`);
  }
  return problems;
}

/** First problem from {@link rowLevelSecurityProblems} (non-strict), or null. Kept for existing callers. */
export async function rowLevelSecurityProblem(): Promise<string | null> {
  return (await rowLevelSecurityProblems())[0] ?? null;
}

/** Evidence tables: rows can be added and read, never changed or removed (zyva_append_only trigger). */
export const APPEND_ONLY_TABLES = ["AuditLog", "ConsentRecord", "PlatformAuditLog", "LoginEvent", "OrganisationStatusChange", "SubscriptionChange", "PaymentEvent", "Invoice", "CreditNote"] as const;

/**
 * Runs `fn` with the append-only triggers on the evidence tables switched off, inside the
 * given transaction only (the DDL is transactional, so other sessions never see it off). Only the
 * table owner can do this: use it for retention purges and test or demo-data cleanup, never in
 * request handling.
 */
export async function withAppendOnlyLifted<T>(tx: { $executeRawUnsafe: (sql: string) => Promise<number> }, fn: () => Promise<T>): Promise<T> {
  const toggle = async (on: boolean) => {
    const verb = on ? "ENABLE" : "DISABLE";
    for (const table of APPEND_ONLY_TABLES) {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ${verb} TRIGGER zyva_append_only, ${verb} TRIGGER zyva_append_only_truncate`);
    }
  };
  await toggle(false);
  const result = await fn();
  await toggle(true);
  return result;
}

export * from "../generated/client/client.js";
