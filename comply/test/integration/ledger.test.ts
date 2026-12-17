import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { LedgerDO } from "../../src/do/ledger-do";
import { genesisHash } from "../../src/ledger/chain";
import { call, E, ledger, signup } from "./helpers";

/** The ledger's answer, or the test fails with its error. */
function ok<T>(r: T): Exclude<T, { error: unknown }> {
  if (r && typeof r === "object" && "error" in r) throw new Error((r as { error: { message: string } }).error.message);
  return r as Exclude<T, { error: unknown }>;
}

describe("LedgerDO", () => {
  it("starts at the project's genesis and chains each entry to the one before", async () => {
    const { key, account } = await signup();
    const L = ledger(account);
    const empty = ok(await L.head(account));
    expect(empty).toMatchObject({ seq: 0, created_at: null });
    expect(empty.entry_hash).toBe(await genesisHash(account));

    const a = ok(await L.append(account, { kind: "test", ref: "a", body: { n: 1 }, actor: "key:key_x" }, null)).entry;
    const b = ok(await L.append(account, { kind: "test", ref: "b", body: { n: 2 }, actor: "key:key_x" }, null)).entry;
    expect(a).toMatchObject({ seq: 1, prev_hash: empty.genesis });
    expect(b).toMatchObject({ seq: 2, prev_hash: a.entry_hash });
    expect(b.created_at).toBeGreaterThanOrEqual(a.created_at);

    const v = await call("GET", "/v1/ledger/verify", { key });
    expect(v.json).toMatchObject({ ok: true, verified_entries: 2, first_break: null, head: { seq: 2, entry_hash: b.entry_hash } });
    expect(v.json.algorithm.genesis).toContain("afs-comply-ledger:v1:");
  });

  it("never forks: concurrent appends get consecutive seqs and the chain verifies", async () => {
    const { account } = await signup();
    const L = ledger(account);
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => L.append(account, { kind: "test", ref: `r${i}`, body: { i }, actor: "key:key_x" }, null)),
    );
    const seqs = results.map((r) => ok(r).entry.seq).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(ok(await L.verify(account))).toMatchObject({ ok: true, verified_entries: 25 });
  });

  it("finds an entry changed in storage, and a removed one", async () => {
    const { key, account } = await signup();
    const L = ledger(account);
    for (let i = 0; i < 4; i++) ok(await L.append(account, { kind: "test", ref: `r${i}`, body: { i }, actor: "key:key_x" }, null));

    // Someone with access to the storage edits entry 3's body.
    await runInDurableObject(L, async (_: LedgerDO, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE entries SET body = ? WHERE seq = 3", '{"i":99}');
    });
    const changed = await call("GET", "/v1/ledger/verify", { key });
    expect(changed.json).toMatchObject({ ok: false, verified_entries: 2, first_break: { seq: 3, reason: "body_hash_mismatch" } });
    expect(changed.json.next_steps[0]).toContain("doesn't verify");

    // ...and removes entry 2 instead.
    await runInDurableObject(L, async (_: LedgerDO, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE entries SET body = ? WHERE seq = 3", '{"i":2}');
      state.storage.sql.exec("DELETE FROM entries WHERE seq = 2");
    });
    expect((await call("GET", "/v1/ledger/verify", { key })).json.first_break).toMatchObject({ seq: 3, reason: "seq_gap" });
  });

  it("belongs to one project, and refuses bodies that are too big or not JSON", async () => {
    const { account } = await signup();
    const L = ledger(account);
    ok(await L.append(account, { kind: "test", ref: "a", body: {}, actor: "key:key_x" }, null));
    expect(await L.append("acct_other", { kind: "test", ref: "a", body: {}, actor: "key:key_x" }, null)).toMatchObject({
      error: { code: "internal" },
    });
    expect(
      await L.append(account, { kind: "test", ref: "a", body: { s: "x".repeat(300 * 1024) }, actor: "key:key_x" }, null),
    ).toMatchObject({
      error: { code: "payload_too_large" },
    });
    expect(await L.append(account, { kind: "test", ref: "a", body: { n: Number.NaN }, actor: "key:key_x" }, null)).toMatchObject({
      error: { code: "bad_request" },
    });
    expect(ok(await L.head(account)).seq).toBe(1);
  });

  it("returns the newest entry per ref", async () => {
    const { account } = await signup();
    const L = ledger(account);
    for (const n of [1, 2, 3])
      ok(await L.append(account, { kind: "receipt", ref: "change.branch_protection", body: { n }, actor: "c" }, null));
    ok(await L.append(account, { kind: "other", ref: "change.branch_protection", body: { n: 9 }, actor: "c" }, null));
    const latest = ok(await L.latest(account, "receipt", ["change.branch_protection", "ops.vuln_scanning"]));
    expect(JSON.parse(latest.entries["change.branch_protection"]!.body)).toEqual({ n: 3 });
    expect(latest.entries["ops.vuln_scanning"]).toBeUndefined();
  });
});

void E;
