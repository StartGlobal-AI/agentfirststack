import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";

// A project created on this service's own host is reported to the site Worker (the SITE_WORKER
// binding), which counts it in the deployment's own analytics like a signup on the apex.
describe("signups on this host", () => {
  it("are reported to the site over internal auth, as service analytics", async () => {
    const seen: { url: string; internal: string | null; body: unknown }[] = [];
    const site = {
      fetch: async (url: string, init: RequestInit) => {
        seen.push({ url, internal: new Headers(init.headers).get("x-afs-internal"), body: JSON.parse(String(init.body)) });
        return Response.json({ counted: true }, { status: 202 });
      },
    } as unknown as Fetcher;
    const ctx = createExecutionContext();
    const req = new Request("https://analytics.example/v1/signup", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.25" },
      body: "{}",
    });
    const res = await worker.fetch(req, { ...env, SITE_WORKER: site, INTERNAL_TOKEN: "internal-secret" } as unknown as typeof env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    const { account_id } = (await res.json()) as { account_id: string };
    expect(seen).toEqual([
      {
        url: "https://site.internal/v1/internal/signups",
        internal: "internal-secret",
        body: { account_id, service: "analytics", url: expect.stringMatching(/^https?:\/\/[^/]+\/v1\/signup$/) },
      },
    ]);
  });
});
