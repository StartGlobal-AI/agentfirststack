import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../../src/env";
import { collectDue } from "../../src/service/collect";
import { CLIENT_ID, CLIENT_SECRET, FakeGitHub, FULL_RULES, testAppKey } from "./fake-github";
import { call, E, hosted, ledger, readKey, signup, tool } from "./helpers";

let env: Bindings;
let gh: FakeGitHub;
let publicKey: CryptoKey;

beforeAll(async () => {
  const k = await testAppKey();
  publicKey = k.publicKey;
  env = hosted({
    GITHUB_APP_ID: "424242",
    GITHUB_APP_SLUG: "comply-test",
    GITHUB_APP_CLIENT_ID: CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    GITHUB_APP_PRIVATE_KEY: k.pem,
  });
});

beforeEach(() => {
  gh = new FakeGitHub(publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(gh.handle);
});
afterEach(() => vi.restoreAllMocks());

/** A fresh org name per test: tokens are cached per installation, orgs per test keep tests apart. */
let orgSeq = 0;
const newOrg = () => `acme${Date.now() % 100000}${orgSeq++}`;

/** An org whose api repo passes everything and whose web repo has no protection and Dependabot alerts off. */
function standardOrg(org: string) {
  gh.orgs[org] = {
    id: 9000 + orgSeq,
    twoFactor: true,
    without2fa: 0,
    members: { dana: "admin", sam: "member" },
    repos: {
      [`${org}/api`]: { rules: FULL_RULES, alerts: 204, fixes: { enabled: true, paused: false } },
      [`${org}/web`]: { rules: [], protection: 404, alerts: 404, fixes: { enabled: true, paused: false } },
    },
  };
}

async function project(org: string, repos = [`${org}/api`, `${org}/web`]) {
  const p = await signup();
  await call("POST", "/v1/workspace", { key: p.key, body: {}, env });
  await call("PUT", "/v1/scope", { key: p.key, body: { github: { org, repos } }, env });
  return p;
}

const cookieOf = (h: Headers) => (h.get("set-cookie") ?? "").split(";")[0]!;

/** Open the connect link, continue, sign in at "GitHub" as `login`, come back. */
async function signIn(connectUrl: string, login: string) {
  const confirm = await call("GET", new URL(connectUrl).pathname, { env });
  expect(confirm.status).toBe(200);
  expect(confirm.text).toContain("Only continue if your own team");
  expect(confirm.headers.get("set-cookie")).toBeNull();
  const open = await call("GET", `${new URL(connectUrl).pathname}?go=1`, { env });
  expect(open.status).toBe(302);
  const to = new URL(open.headers.get("location")!);
  expect(to.origin + to.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(to.searchParams.get("client_id")).toBe(CLIENT_ID);
  expect(to.searchParams.get("redirect_uri")).toBe("http://comply.test/github/callback");
  const cookie = cookieOf(open.headers);
  const back = await call("GET", `/github/callback?code=code-${login}&state=${to.searchParams.get("state")}`, { env, headers: { cookie } });
  return { open, back, cookie, state: to.searchParams.get("state")! };
}

const byId = (r: { json: { checks: { id: string }[] } }, id: string) => r.json.checks.find((c) => c.id === id) as Record<string, any>;

describe("connecting GitHub", () => {
  it("is unavailable on a deployment without a GitHub App", async () => {
    const p = await project(newOrg());
    const r = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" } });
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe("not_configured");
    expect(r.json.error.hint).toContain("pnpm afs github-app");
  });

  it("needs the org in the scope first", async () => {
    const p = await signup();
    await call("POST", "/v1/workspace", { key: p.key, body: {}, env });
    const r = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    expect(r.status).toBe(409);
    expect(r.json.error.hint).toContain("/v1/scope");
  });

  it("returns the same link when asked again; read keys don't get it; the check waits on an owner", async () => {
    const org = newOrg();
    const p = await project(org);
    const a = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    expect(a.status).toBe(201);
    expect(a.json.connect_url).toMatch(/^http:\/\/comply\.test\/github\/connect\/src_[0-9a-z]{16}\.[0-9a-f]{40}$/);
    expect(a.json.next_steps[0]).toContain(`owner of the ${org} GitHub organization`);
    const b = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    expect(b.status).toBe(200);
    expect(b.json).toMatchObject({ existing: true, connect_url: a.json.connect_url });
    const read = await readKey(p.key);
    const listed = await call("GET", "/v1/sources", { key: read, env });
    expect(listed.json.sources[0]).toMatchObject({ status: "pending", connect_url: null });
    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    expect(byId(r, "change.branch_protection")).toMatchObject({ status: "waiting_on_owner", owner: "person:github_owner" });
  });

  it("connects when an owner signs in, collects at once, and the readiness check judges the receipts", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await project(org);
    const src = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    const { back } = await signIn(src.json.connect_url, "dana");
    expect(back.status).toBe(200);
    expect(back.text).toContain("GitHub is connected");
    expect(back.headers.get("content-security-policy")).toContain("default-src 'none'");

    const s = await call("GET", `/v1/sources/${src.json.source.id}`, { key: p.key, env });
    expect(s.json.source).toMatchObject({ status: "connected", org, repository_selection: "all" });
    expect(s.json.source.connect_url).toBeUndefined();
    // The link is used up.
    expect((await call("GET", new URL(src.json.connect_url).pathname, { env })).status).toBe(404);

    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    expect(byId(r, "access.github_2fa_required")).toMatchObject({ status: "ok" });
    const bp = byId(r, "change.branch_protection");
    expect(bp).toMatchObject({ status: "failing", owner: "agent" });
    expect(bp.detail).toBe(
      `${org}/web is missing a pull request with an approval, passing status checks, no force pushes and no deletion.`,
    );
    expect(byId(r, "ops.vuln_scanning").detail).toBe(`${org}/web has Dependabot alerts off.`);

    // The receipt: trimmed answers (no billing email, no member logins), rerun commands, its place in the ledger.
    const ev = await call("GET", `/v1/evidence/${bp.receipts[0]}`, { key: p.key, env });
    expect(ev.status).toBe(200);
    expect(ev.json.receipt).toMatchObject({
      check: "change.branch_protection",
      catalog_version: "0.1.0",
      collected_by: { collector: "comply/github", version: "0.1.0" },
      requested_by: "connect",
      covers: { org, repos: [`${org}/api`, `${org}/web`] },
    });
    expect(ev.json.receipt.rerun).toContain(`gh api repos/${org}/web/branches/main/protection`);
    expect(ev.json.ledger.actor).toBe("comply/github@0.1.0");
    const tfa = await call("GET", `/v1/evidence/${byId(r, "access.github_2fa_required").receipts[0]}`, { key: p.key, env });
    expect(JSON.stringify(tfa.json.receipt)).not.toContain("billing@example.com");
    expect(tfa.json.receipt.calls[1].answer).toEqual({ count: 0, capped: false });

    // Who connected it is recorded as a role, never a login; the chain still verifies.
    const connected = await ledger(p.account).latest(p.account, "source.connected", [src.json.source.id]);
    if ("error" in connected) throw new Error(connected.error.message);
    expect(connected.entries[src.json.source.id]!.actor).toBe("person:github_owner");
    expect(connected.entries[src.json.source.id]!.body).not.toContain("dana");
    expect((await call("GET", "/v1/ledger/verify", { key: p.key, env })).json.ok).toBe(true);
  });

  it("refuses someone who isn't an owner of the org", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await project(org);
    const src = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    const { back } = await signIn(src.json.connect_url, "sam");
    expect(back.status).toBe(403);
    expect(back.text).toContain(`Only an owner of ${org}`);
    expect((await call("GET", "/v1/sources", { key: p.key, env })).json.sources[0].status).toBe("pending");
  });

  it("sends an owner to install the app first, then back through the same link", async () => {
    const org = newOrg();
    standardOrg(org);
    const p = await project(org);
    const src = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    const first = await signIn(src.json.connect_url, "dana");
    expect(first.back.status).toBe(200);
    expect(first.back.text).toContain("https://github.com/apps/comply-test/installations/new");
    gh.install(org);
    // GitHub sends them to the setup URL after installing; the cookie leads back to their link.
    const setup = await call("GET", "/github/setup?installation_id=1&setup_action=install", { env, headers: { cookie: first.cookie } });
    expect(setup.status).toBe(302);
    expect(setup.headers.get("location")).toBe(`${new URL(src.json.connect_url).pathname}?go=1`);
    const again = await signIn(src.json.connect_url, "dana");
    expect(again.back.text).toContain("GitHub is connected");
  });

  it("never takes an installation from the redirect, a wrong state, or another org", async () => {
    const org = newOrg();
    standardOrg(org);
    const evil = newOrg();
    gh.orgs[evil] = { id: 1, twoFactor: true, members: { dana: "admin" }, repos: {} };
    gh.install(evil); // dana owns another org with the app installed
    const p = await project(org);
    const src = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    const { cookie, state } = await signIn(src.json.connect_url, "dana");
    // Not installed on the scope's org: the app on another org doesn't count.
    expect((await call("GET", "/v1/sources", { key: p.key, env })).json.sources[0].status).toBe("pending");
    // A state that isn't this browser's, or no cookie at all.
    expect((await call("GET", `/github/callback?code=code-dana&state=${state}x`, { env, headers: { cookie } })).status).toBe(400);
    expect((await call("GET", `/github/callback?code=code-dana&state=${state}`, { env })).status).toBe(400);
    // The setup URL's installation_id is ignored without the cookie.
    const setup = await call("GET", `/github/setup?installation_id=${gh.install(org)}`, { env });
    expect(setup.status).toBe(200);
    expect((await call("GET", "/v1/sources", { key: p.key, env })).json.sources[0].status).toBe("pending");
  });
});

describe("collecting", () => {
  async function connected(org: string) {
    const p = await project(org);
    const src = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    await signIn(src.json.connect_url, "dana");
    return { ...p, source: src.json.source.id as string };
  }
  const age = (source: string, ms: number) =>
    E.DB.prepare("UPDATE sources SET last_collected_at = last_collected_at - ?, next_collect_at = next_collect_at - ? WHERE id = ?")
      .bind(ms, ms, source)
      .run();

  it("verify collects now, at most once a minute, over REST and MCP", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await connected(org);
    const soon = await call("POST", `/v1/sources/${p.source}/verify`, { key: p.key, env });
    expect(soon.status).toBe(429);
    expect(soon.json.error.code).toBe("too_soon");
    // The owner fixes acme/web.
    gh.orgs[org]!.repos[`${org}/web`] = { rules: FULL_RULES, alerts: 204, fixes: { enabled: true, paused: false } };
    await age(p.source, 120_000);
    const v = await call("POST", `/v1/sources/${p.source}/verify`, { key: p.key, env });
    expect(v.status).toBe(200);
    expect(v.json.collected).toBe(true);
    expect(v.json.receipts.map((x: { pass: boolean }) => x.pass)).toEqual([true, true, true]);
    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    expect(r.json.counts.ok).toBe(3);
    expect(r.json.ready).toBe(false); // the catalog is incomplete
    await age(p.source, 120_000);
    const m = await tool(p.key, "verify_source", { source_id: p.source }, env);
    expect(m.isError).toBe(false);
    expect(m.data.collected).toBe(true);
    // On a deployment without the app, it says so instead of collecting.
    await age(p.source, 120_000);
    const off = await tool(p.key, "verify_source", { source_id: p.source });
    expect(off.data).toMatchObject({ collected: false, reason: "This deployment has no GitHub App." });
  });

  it("says when it can't tell: the 2FA setting hidden, a repository outside the installation", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.orgs[org]!.twoFactor = null;
    gh.orgs[org]!.without2fa = 422;
    gh.orgs[org]!.repos[`${org}/web`]!.hidden = true;
    gh.install(org);
    const p = await connected(org);
    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    const tfa = byId(r, "access.github_2fa_required");
    expect(tfa).toMatchObject({ status: "unavailable", owner: "person:github_owner" });
    expect(tfa.fix).toContain("Administration: read");
    const bp = byId(r, "change.branch_protection");
    expect(bp).toMatchObject({ status: "unavailable", owner: "person:github_owner" });
    expect(bp.fix).toContain(`Add ${org}/web to the GitHub App's installation`);
    expect(bp.fix).toContain(`/v1/sources/${p.source}/verify`);
  });

  it("marks the source broken when the app is uninstalled; passing evidence turns into a warning", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await connected(org);
    gh.uninstall(org);
    await age(p.source, 120_000);
    const v = await call("POST", `/v1/sources/${p.source}/verify`, { key: p.key, env });
    expect(v.json).toMatchObject({ collected: false, source: { status: "broken" } });
    expect(v.json.reason).toContain("uninstalled");
    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    expect(byId(r, "access.github_2fa_required")).toMatchObject({ status: "warning", owner: "person:github_owner" });
    // Collecting again says to reconnect, and a new link does.
    await age(p.source, 120_000);
    const blocked = await call("POST", `/v1/sources/${p.source}/verify`, { key: p.key, env });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error.hint).toContain("new connect link");
    const again = await call("POST", "/v1/sources", { key: p.key, body: { kind: "github" }, env });
    expect(again.json.connect_url).toBeTruthy();
  });

  it("the cron collects sources that are due, once", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await connected(org);
    const later = Date.now() + 25 * 3_600_000;
    const before = (await ledger(p.account).head(p.account)) as { seq: number };
    const first = await collectDue(env, later, 1000);
    expect(first.collected).toBeGreaterThanOrEqual(1);
    const after = (await ledger(p.account).head(p.account)) as { seq: number };
    expect(after.seq).toBe(before.seq + 3);
    expect((await collectDue(env, later, 1000)).collected).toBe(0);
  });

  it("evidence about an org the scope no longer names doesn't count", async () => {
    const org = newOrg();
    standardOrg(org);
    gh.install(org);
    const p = await connected(org);
    await call("PUT", "/v1/scope", { key: p.key, body: { github: { org: "other-org", repos: ["other-org/api"] } }, env });
    const r = await call("GET", "/v1/readiness", { key: p.key, env });
    expect(byId(r, "change.branch_protection")).toMatchObject({ status: "missing", owner: "agent" });
    expect(byId(r, "change.branch_protection").detail).toContain(`connected to ${org}`);
  });

  it("GET /v1/evidence/:id finds receipts only", async () => {
    const p = await signup();
    expect((await call("GET", "/v1/evidence/rcpt_0000000000000000", { key: p.key })).status).toBe(404);
    expect((await call("GET", "/v1/evidence/nope", { key: p.key })).status).toBe(404);
  });
});
