import * as argon2 from "argon2";

/**
 * Argon2id with the library defaults (64 MiB memory, 3 passes, 4 lanes). Each hash or verify holds
 * its 64 MiB until it finishes, so a burst of sign-ins could take hundreds of megabytes at once and
 * get the container killed. At most PASSWORD_HASH_CONCURRENCY run at a time (default 2); the rest
 * wait their turn. Sizing evidence: docs/CONTAINER.md.
 */
const OPTIONS = { type: argon2.argon2id } as const;

export function passwordHashConcurrency(env: NodeJS.ProcessEnv = process.env) {
  const value = Number(env.PASSWORD_HASH_CONCURRENCY ?? 2);
  return Number.isInteger(value) && value >= 1 && value <= 16 ? value : 2;
}

let running = 0;
let limit = passwordHashConcurrency();
const waiting: Array<() => void> = [];

async function limited<T>(work: () => Promise<T>): Promise<T> {
  // A finishing hash hands its slot straight to the next waiter, so a newcomer can never slip in
  // between and push the count over the limit.
  if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

export const hashPassword = (password: string) => limited(() => argon2.hash(password, OPTIONS));
export const verifyPassword = (hash: string, password: string) => limited(() => argon2.verify(hash, password));

/** For tests and the memory measurement: how many hashes are running and waiting right now. */
export const passwordHashLoad = () => ({ running, waiting: waiting.length, limit });
/** For tests only. */
export function setPasswordHashConcurrency(value: number) { limit = value; }
