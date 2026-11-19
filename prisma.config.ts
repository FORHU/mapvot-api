import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // Not env("DATABASE_URL"): that throws when unset, which breaks `prisma generate`
  // in the Docker build (no database there). Commands that connect still fail loudly.
  datasource: { url: process.env.DATABASE_URL ?? "" },
});
