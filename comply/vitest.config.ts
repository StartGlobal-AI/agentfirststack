import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects: pure logic (the hash chain, the catalog, the readiness evaluation) in Node, and the
// whole Worker + LedgerDO + D1 inside workerd via @cloudflare/vitest-plugin.
export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"], environment: "node" } },
      {
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              // The read limit stays out of the way (a test makes many reads with one key).
              ratelimits: {
                READ_LIMITER: { namespace_id: "42051", simple: { limit: 1_000_000, period: 60 } },
              },
              // The site Worker isn't part of this run: a placeholder keeps workerd starting.
              serviceBindings: {
                SITE_WORKER: () => new Response("not wired in tests", { status: 503 }),
              },
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
                // The shared identity DB (AUTH_DB), as on the hosted platform.
                TEST_AUTH_MIGRATIONS: await readD1Migrations("../site/migrations"),
                DEV_MODE: "true",
                // Hosted vars stay neutral in tests (and override a local .dev.vars); fair-use tests set their own.
                PUBLIC_BASE_URL: "",
                AUTH_ISSUER: "",
                SIGNUP_HOURLY_LIMIT: "0",
                INTERNAL_TOKEN: "",
                MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY: "",
                UNCLAIMED_MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY: "",
                // No GitHub App by default (a local .dev.vars may have one); the connector's tests set their own.
                GITHUB_APP_ID: "",
                GITHUB_APP_SLUG: "",
                GITHUB_APP_CLIENT_ID: "",
                GITHUB_APP_CLIENT_SECRET: "",
                GITHUB_APP_PRIVATE_KEY: "",
              },
            },
          })),
        ],
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          setupFiles: ["./test/integration/setup.ts"],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
