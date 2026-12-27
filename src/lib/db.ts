import { PrismaPg } from "@prisma/adapter-pg";
import { attachDatabasePool } from "@vercel/functions";
import { Pool } from "pg";
import { PrismaClient } from "@/generated/prisma/client";

// On Vercel, a function instance is frozen between requests, so a pooled
// connection left open can sit idle against Neon for a long time. That idle
// connection can stop Neon from suspending. attachDatabasePool keeps the instance
// alive just long enough for idle connections to close (idleTimeoutMillis)
// before it's frozen. It does nothing outside Vercel.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  idleTimeoutMillis: 5_000,
});
attachDatabasePool(pool);

const adapter = new PrismaPg(pool);

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
