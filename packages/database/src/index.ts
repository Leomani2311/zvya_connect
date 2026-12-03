import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/client/client.js";

const globalForPrisma = globalThis as unknown as { zyvaPrisma?: PrismaClient };

export const prisma = globalForPrisma.zyvaPrisma ?? new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

if (process.env.NODE_ENV !== "production") globalForPrisma.zyvaPrisma = prisma;

export * from "../generated/client/client.js";
