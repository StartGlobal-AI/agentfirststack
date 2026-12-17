/**
 * The ledger's hash chain, as pure functions: the LedgerDO uses them to append and verify, and an
 * offline verifier (shipped with exports, MIT) does the same with no account.
 *
 *   body_sha256 = sha256(canonical(body))
 *   entry_hash  = sha256(prev_hash ‖ canonical({ v, seq, kind, ref, sha256: body_sha256, actor, created_at }))
 *   prev_hash of entry 1 = genesis = sha256("afs-comply-ledger:v1:" ‖ account_id)
 *
 * Hashes are lowercase hex; ‖ is string concatenation (prev_hash is always 64 hex characters, so
 * the split is unambiguous). canonical() is RFC 8785 (JCS) for the JSON Comply writes: object
 * keys sorted by UTF-16 code units, no whitespace, numbers as JSON.stringify writes them.
 * The genesis binds the chain to its project, so entries can't be moved to another project's.
 */

export const CHAIN_VERSION = 1;
export const HASH_RE = /^[0-9a-f]{64}$/;

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** RFC 8785 canonical JSON. Throws on values JSON can't represent (NaN, Infinity, undefined in arrays, functions). */
export function canonical(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonical JSON: numbers must be finite");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonical JSON: can't encode a ${typeof value}`);
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const genesisHash = (accountId: string) => sha256Hex(`afs-comply-ledger:v${CHAIN_VERSION}:${accountId}`);

/** The part of an entry the chain covers. The body itself is covered through its sha256. */
export interface EntryMeta {
  seq: number;
  kind: string;
  ref: string;
  /** sha256 of canonical(body) */
  sha256: string;
  actor: string;
  created_at: number;
}

export const entryHash = (prevHash: string, meta: EntryMeta) =>
  sha256Hex(
    prevHash +
      canonical({
        v: CHAIN_VERSION,
        seq: meta.seq,
        kind: meta.kind,
        ref: meta.ref,
        sha256: meta.sha256,
        actor: meta.actor,
        created_at: meta.created_at,
      }),
  );

/** A stored entry: the meta, the canonical body and both hashes. */
export interface StoredEntry extends EntryMeta {
  body: string;
  prev_hash: string;
  entry_hash: string;
}

export interface ChainBreak {
  seq: number;
  reason: "seq_gap" | "body_hash_mismatch" | "prev_hash_mismatch" | "entry_hash_mismatch" | "not_canonical";
  detail: string;
}

/**
 * Check one entry against the previous entry's hash and the seq it should have. Returns the break,
 * or null when the entry is sound. The caller walks the entries in order.
 */
export async function checkEntry(e: StoredEntry, expectedSeq: number, prevHash: string): Promise<ChainBreak | null> {
  if (e.seq !== expectedSeq)
    return { seq: e.seq, reason: "seq_gap", detail: `Expected entry ${expectedSeq}, found ${e.seq}: entries are missing.` };
  let reparsed: string;
  try {
    reparsed = canonical(JSON.parse(e.body));
  } catch {
    return { seq: e.seq, reason: "not_canonical", detail: "The stored body is not valid JSON." };
  }
  if (reparsed !== e.body) return { seq: e.seq, reason: "not_canonical", detail: "The stored body is not in canonical form." };
  if ((await sha256Hex(e.body)) !== e.sha256)
    return { seq: e.seq, reason: "body_hash_mismatch", detail: "The body doesn't match its sha256: it was changed after it was written." };
  if (e.prev_hash !== prevHash) return { seq: e.seq, reason: "prev_hash_mismatch", detail: "prev_hash doesn't match the entry before it." };
  if ((await entryHash(prevHash, e)) !== e.entry_hash)
    return { seq: e.seq, reason: "entry_hash_mismatch", detail: "entry_hash doesn't match the entry's contents." };
  return null;
}

/** Verify a whole chain held in memory (the offline verifier's core; the DO pages through SQLite instead). */
export async function verifyChain(
  accountId: string,
  entries: StoredEntry[],
): Promise<{ ok: boolean; entries: number; head: string; first_break: ChainBreak | null }> {
  let prev = await genesisHash(accountId);
  let n = 0;
  for (const e of entries) {
    const bad = await checkEntry(e, n + 1, prev);
    if (bad) return { ok: false, entries: n, head: prev, first_break: bad };
    prev = e.entry_hash;
    n++;
  }
  return { ok: true, entries: n, head: prev, first_break: null };
}
