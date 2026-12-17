import { describe, expect, it } from "vitest";
import { canonical, entryHash, genesisHash, sha256Hex, type StoredEntry, verifyChain } from "../../src/ledger/chain";

async function chain(account: string, bodies: unknown[]): Promise<StoredEntry[]> {
  const out: StoredEntry[] = [];
  let prev = await genesisHash(account);
  for (const [i, b] of bodies.entries()) {
    const body = canonical(b);
    const meta = {
      seq: i + 1,
      kind: "test",
      ref: `r${i}`,
      sha256: await sha256Hex(body),
      actor: "key:key_test",
      created_at: 1_700_000_000_000 + i,
    };
    const entry_hash = await entryHash(prev, meta);
    out.push({ ...meta, body, prev_hash: prev, entry_hash });
    prev = entry_hash;
  }
  return out;
}

describe("canonical JSON (RFC 8785)", () => {
  it("sorts keys at every depth, drops whitespace and undefined members", () => {
    expect(canonical({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" }, u: undefined })).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonical([true, null, 1.5, "é\n"])).toBe('[true,null,1.5,"é\\n"]');
  });

  it("matches the RFC 8785 examples for numbers and key order", () => {
    expect(canonical({ "\u20ac": 1, "\r": 2, "1": 3, "\ud83d\ude00": 4, "\u0080": 5, "\u00f6": 6 })).toBe(
      '{"\\r":2,"1":3,"\u0080":5,"\u00f6":6,"\u20ac":1,"\ud83d\ude00":4}',
    );
    expect(canonical([1e21, 1e-7, -0, 0.000001, 333333333.33333329])).toBe("[1e+21,1e-7,0,0.000001,333333333.3333333]");
  });

  it("refuses what JSON can't hold", () => {
    expect(() => canonical(Number.NaN)).toThrow();
    expect(() => canonical({ a: Infinity })).toThrow();
    expect(() => canonical(() => 1)).toThrow();
  });
});

describe("hash chain", () => {
  it("binds the genesis to the project", async () => {
    expect(await genesisHash("acct_a")).toBe(await sha256Hex("afs-comply-ledger:v1:acct_a"));
    expect(await genesisHash("acct_a")).not.toBe(await genesisHash("acct_b"));
  });

  it("verifies a sound chain, and an empty one", async () => {
    const entries = await chain("acct_a", [{ x: 1 }, { y: [1, 2] }, { z: "three" }]);
    const r = await verifyChain("acct_a", entries);
    expect(r).toMatchObject({ ok: true, entries: 3, first_break: null, head: entries[2]!.entry_hash });
    expect(await verifyChain("acct_a", [])).toMatchObject({ ok: true, entries: 0, head: await genesisHash("acct_a") });
  });

  it("finds a changed body, a changed field, a removed entry and a chain from another project", async () => {
    const entries = await chain("acct_a", [{ x: 1 }, { y: 2 }, { z: 3 }]);

    const body = entries.map((e) => ({ ...e }));
    body[1]!.body = canonical({ y: 3 });
    expect((await verifyChain("acct_a", body)).first_break).toMatchObject({ seq: 2, reason: "body_hash_mismatch" });

    const actor = entries.map((e) => ({ ...e }));
    actor[0]!.actor = "key:key_other";
    expect((await verifyChain("acct_a", actor)).first_break).toMatchObject({ seq: 1, reason: "entry_hash_mismatch" });

    const gap = [entries[0]!, entries[2]!];
    expect((await verifyChain("acct_a", gap)).first_break).toMatchObject({ seq: 3, reason: "seq_gap" });

    expect((await verifyChain("acct_b", entries)).first_break).toMatchObject({ seq: 1, reason: "prev_hash_mismatch" });

    const loose = entries.map((e) => ({ ...e }));
    loose[2]!.body = '{ "z": 3 }';
    expect((await verifyChain("acct_a", loose)).first_break).toMatchObject({ seq: 3, reason: "not_canonical" });
  });
});
