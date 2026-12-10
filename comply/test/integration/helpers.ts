import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { Bindings } from "../../src/env";
import { app } from "../../src/index";

export const E = env as unknown as Bindings;
export const B = "http://comply.test";

/** Env with some vars or bindings changed (fair-use controls, ...). */
export const hosted = (vars: Partial<Bindings>): Bindings => ({ ...E, ...vars });

export interface Res {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

export async function call(
  method: string,
  path: string,
  opts: { key?: string; body?: unknown; raw?: string; ip?: string; headers?: Record<string, string>; env?: Bindings } = {},
): Promise<Res> {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`${B}${path}`, {
      method,
      headers: {
        ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
        ...(opts.body !== undefined || opts.raw !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.ip ? { "cf-connecting-ip": opts.ip } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    }),
    opts.env ?? E,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

let ipSeq = 0;
const nextIp = () => `198.51.${100 + Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

export async function signup() {
  const r = await call("POST", "/v1/signup", { body: {}, ip: nextIp() });
  return { key: r.json.api_key as string, account: r.json.account_id as string, keyId: r.json.key_id as string | undefined };
}

export async function readKey(key: string): Promise<string> {
  const r = await call("POST", "/v1/keys", { key, body: { scope: "read" } });
  return r.json.api_key as string;
}

export const ledger = (account: string) => E.LEDGER.get(E.LEDGER.idFromName(account));

export async function mcp(key: string, method: string, params: unknown = {}, env?: Bindings) {
  return call("POST", "/mcp", {
    key,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method, params },
    env,
  });
}

/** A tool call's result: the parsed JSON of its first text item. */
export async function tool(key: string, name: string, args: Record<string, unknown> = {}, env?: Bindings) {
  const r = await mcp(key, "tools/call", { name, arguments: args }, env);
  const text = r.json?.result?.content?.[0]?.text as string | undefined;
  return { isError: !!r.json?.result?.isError, data: text ? JSON.parse(text) : null, raw: r };
}
