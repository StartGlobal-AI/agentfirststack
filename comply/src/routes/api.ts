import { publicBaseUrl, readJson } from "@afs/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import type { Ctx } from "../service/context";
import { getControl, listControls } from "../service/controls";
import { ledgerHead, verifyLedger } from "../service/ledger";
import { getReadiness } from "../service/readiness";
import { createWorkspace, getScope, getWorkspace, setScope } from "../service/workspace";

/** Service context for an authenticated request. */
export const ctxOf = (c: Context<AppEnv>): Ctx => ({
  env: c.env,
  accountId: c.var.auth.accountId,
  auth: c.var.auth,
  baseUrl: publicBaseUrl(c),
});

/** JSON body as-is (empty = {}); services validate it with their own schema. */
const body = (c: Context<AppEnv>) => readJson(c, z.unknown());

/** /v1/* — thin: parse, call the service, return JSON. Auth is applied by the parent app. */
export const api = new Hono<AppEnv>();

api.post("/workspace", async (c) => {
  const r = await createWorkspace(ctxOf(c), await body(c));
  return c.json(r, r.existing ? 200 : 201);
});
api.get("/workspace", async (c) => c.json(await getWorkspace(ctxOf(c))));

api.get("/scope", async (c) => c.json(await getScope(ctxOf(c))));
api.put("/scope", async (c) => c.json(await setScope(ctxOf(c), await body(c))));

api.get("/readiness", async (c) => c.json(await getReadiness(ctxOf(c), c.req.query())));

api.get("/controls", (c) => c.json(listControls(ctxOf(c), c.req.query())));
api.get("/controls/:id", (c) => c.json(getControl(ctxOf(c), c.req.param("id"))));

api.get("/ledger/head", async (c) => c.json(await ledgerHead(ctxOf(c))));
api.get("/ledger/verify", async (c) => c.json(await verifyLedger(ctxOf(c))));
