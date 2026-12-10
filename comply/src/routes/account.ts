import { forbidden, INTERNAL_KEY_ID } from "@afs/shared";
import { Hono } from "hono";
import type { AppEnv } from "../env";

/**
 * DELETE /v1/account: the platform's purge of a deleted project. Internal plumbing, not an agent
 * capability (no MCP tool): only the site's purge cron calls it, over a service binding with
 * internal auth.
 *
 * Comply deletes no evidence, ever (docs/proposals/comply.md, "Retention: nothing is deleted"):
 * the workspace, its scope versions and the ledger stay under the account id the identity purge
 * keeps. A deleted project's keys already stop working everywhere. Once sources exist, this is
 * where collection stops and their tokens are erased; until then there is nothing to remove.
 */
export const account = new Hono<AppEnv>();

account.delete("/account", async (c) => {
  if (c.var.auth.keyId !== INTERNAL_KEY_ID)
    throw forbidden(
      "API keys can't erase a project's compliance data.",
      "Compliance evidence is never deleted. Projects are deleted on the platform (the owner, in the dashboard); Comply then stops collecting and keeps the evidence.",
    );
  return c.json({
    account_id: c.var.auth.accountId,
    done: true,
    deleted: { source_tokens: 0 },
    kept: ["workspace", "scope versions", "ledger"],
  });
});
