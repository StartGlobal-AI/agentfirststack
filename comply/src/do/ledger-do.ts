import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";
import {
  canonical,
  CHAIN_VERSION,
  type ChainBreak,
  checkEntry,
  entryHash,
  genesisHash,
  sha256Hex,
  type StoredEntry,
} from "../ledger/chain";

/** An entry as the API shows it: everything but the body. */
export interface EntryView {
  seq: number;
  kind: string;
  ref: string;
  sha256: string;
  actor: string;
  created_at: number;
  prev_hash: string;
  entry_hash: string;
}

/** An entry with its body, as latest() returns it. */
export interface LatestEntry {
  seq: number;
  created_at: number;
  actor: string;
  /** The canonical JSON body, as stored. */
  body: string;
}

export interface AppendInput {
  /** What happened: workspace.created, scope.set, receipt, ... */
  kind: string;
  /** What it's about: a workspace id, a control id, ... */
  ref: string;
  /** The content. Stored canonical; the chain covers its sha256. */
  body: unknown;
  /** Who did it: key:<key_id>, oauth:<grant_id>, internal, comply/<connector>@<version>. */
  actor: string;
}

export type LedgerError = { error: { code: string; message: string; hint?: string } };

export interface Head {
  seq: number;
  /** The last entry's hash; the genesis hash for an empty ledger. */
  entry_hash: string;
  created_at: number | null;
  genesis: string;
}

export interface VerifyResult {
  ok: boolean;
  /** Entries checked and sound, from 1. */
  verified_entries: number;
  head: Head;
  first_break: ChainBreak | null;
}

/** A stored body is at most this big (canonical JSON, bytes). */
export const MAX_BODY_BYTES = 256 * 1024;
const PAGE = 500;
const DAY = 86_400_000;

type Row = Record<string, SqlStorageValue>;

/**
 * One SQLite-backed Durable Object per project (idFromName(account_id)): the project's
 * append-only, hash-chained ledger. It is the single writer, so the chain never forks: appends
 * run one at a time, from reading the head to writing the entry. Today the input gate already
 * keeps other calls out (the awaits are crypto, not I/O); the lock keeps it so once an append also
 * awaits I/O (raw answers to R2). There is no method that changes or removes an entry. Formulas:
 * src/ledger/chain.ts.
 */
export class LedgerDO extends DurableObject<Bindings> {
  private sql: SqlStorage;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        seq         INTEGER PRIMARY KEY,
        kind        TEXT NOT NULL,
        ref         TEXT NOT NULL,
        sha256      TEXT NOT NULL,
        body        TEXT NOT NULL,
        actor       TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        prev_hash   TEXT NOT NULL,
        entry_hash  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entries_kind_ref ON entries(kind, ref, seq);
      CREATE INDEX IF NOT EXISTS entries_created ON entries(created_at);
      -- Phase 2: the head, timestamped once a day by an outside RFC 3161 authority.
      CREATE TABLE IF NOT EXISTS daily_roots (day TEXT PRIMARY KEY, seq INTEGER NOT NULL, head TEXT NOT NULL, tsa_token TEXT);
    `);
    // The body's own id (a receipt's rcpt_...), to find an entry by it. Derived from the body, so
    // outside the chain: item() checks the body says the same.
    const cols = this.sql.exec("PRAGMA table_info(entries)").toArray();
    if (!cols.some((c) => c.name === "item")) this.sql.exec("ALTER TABLE entries ADD COLUMN item TEXT");
    this.sql.exec("CREATE INDEX IF NOT EXISTS entries_item ON entries(item) WHERE item IS NOT NULL");
  }

  /** The project this ledger belongs to: set by the first call, the same on every call after. */
  private bind(accountId: string): LedgerError | null {
    const row = this.sql.exec("SELECT v FROM meta WHERE k = 'account'").toArray()[0];
    if (!row) {
      this.sql.exec("INSERT INTO meta (k, v) VALUES ('account', ?), ('chain_version', ?)", accountId, String(CHAIN_VERSION));
      return null;
    }
    if (row.v !== accountId)
      return { error: { code: "internal", message: "This ledger belongs to another project.", hint: "Report this to the operator." } };
    return null;
  }

  /** Run appends one at a time, in arrival order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => {});
    return run;
  }

  private last(): Row | undefined {
    return this.sql.exec("SELECT seq, entry_hash, created_at FROM entries ORDER BY seq DESC LIMIT 1").toArray()[0];
  }

  async append(accountId: string, input: AppendInput, perDay: number | null = null): Promise<{ entry: EntryView } | LedgerError> {
    return this.serial(async () => {
      const bad = this.bind(accountId);
      if (bad) return bad;
      let body: string;
      try {
        body = canonical(input.body);
      } catch (e) {
        return { error: { code: "bad_request", message: `The entry's body isn't JSON: ${(e as Error).message}.` } };
      }
      if (new TextEncoder().encode(body).length > MAX_BODY_BYTES)
        return {
          error: {
            code: "payload_too_large",
            message: `An entry's body is at most ${MAX_BODY_BYTES} bytes.`,
            hint: "Send less in one call.",
          },
        };
      const now = Date.now();
      if (perDay !== null) {
        const dayStart = now - (now % DAY);
        const n = Number(this.sql.exec("SELECT COUNT(*) AS n FROM entries WHERE created_at >= ?", dayStart).one().n);
        if (n >= perDay)
          return {
            error: {
              code: "daily_limit",
              message: `This project's ledger took its ${perDay} entries for today (UTC).`,
              hint: "Writes to Comply resume at 00:00 UTC. GET /llms.txt (Limits) lists the limits.",
            },
          };
      }
      const last = this.last();
      const seq = last ? Number(last.seq) + 1 : 1;
      const prev = last ? String(last.entry_hash) : await genesisHash(accountId);
      // created_at never goes backwards, even if the clock does: the chain is in time order.
      const created_at = Math.max(now, last ? Number(last.created_at) : 0);
      const meta = { seq, kind: input.kind, ref: input.ref, sha256: await sha256Hex(body), actor: input.actor, created_at };
      const entry_hash = await entryHash(prev, meta);
      const item =
        input.body && typeof input.body === "object" && typeof (input.body as { id?: unknown }).id === "string"
          ? (input.body as { id: string }).id
          : null;
      this.sql.exec(
        "INSERT INTO entries (seq, kind, ref, sha256, body, actor, created_at, prev_hash, entry_hash, item) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        seq,
        meta.kind,
        meta.ref,
        meta.sha256,
        body,
        meta.actor,
        created_at,
        prev,
        entry_hash,
        item,
      );
      return { entry: { ...meta, prev_hash: prev, entry_hash } };
    });
  }

  async head(accountId: string): Promise<Head | LedgerError> {
    const bad = this.bind(accountId);
    if (bad) return bad;
    const genesis = await genesisHash(accountId);
    const last = this.last();
    return last
      ? { seq: Number(last.seq), entry_hash: String(last.entry_hash), created_at: Number(last.created_at), genesis }
      : { seq: 0, entry_hash: genesis, created_at: null, genesis };
  }

  /** Recompute the whole chain from the genesis, a page at a time, up to the head as it was when this started. */
  async verify(accountId: string): Promise<VerifyResult | LedgerError> {
    const head = await this.head(accountId);
    if ("error" in head) return head;
    let prev = head.genesis;
    let n = 0;
    while (n < head.seq) {
      const rows = this.sql
        .exec("SELECT * FROM entries WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?", n, head.seq, PAGE)
        .toArray() as unknown as StoredEntry[];
      if (!rows.length) break;
      for (const e of rows) {
        const bad = await checkEntry(e, n + 1, prev);
        if (bad) return { ok: false, verified_entries: n, head, first_break: bad };
        prev = e.entry_hash;
        n++;
      }
    }
    if (n !== head.seq)
      return {
        ok: false,
        verified_entries: n,
        head,
        first_break: { seq: n + 1, reason: "seq_gap", detail: `Expected entry ${n + 1}, found none: entries are missing.` },
      };
    if (prev !== head.entry_hash)
      return {
        ok: false,
        verified_entries: n,
        head,
        first_break: { seq: n, reason: "entry_hash_mismatch", detail: "The chain doesn't end at the head." },
      };
    return { ok: true, verified_entries: n, head, first_break: null };
  }

  /** The entry whose body has this id (e.g. a receipt), with its place in the chain; null when there is none. */
  async item(accountId: string, id: string): Promise<{ entry: (EntryView & { body: string }) | null } | LedgerError> {
    const bad = this.bind(accountId);
    if (bad) return bad;
    const row = this.sql
      .exec(
        "SELECT seq, kind, ref, sha256, body, actor, created_at, prev_hash, entry_hash FROM entries WHERE item = ? ORDER BY seq LIMIT 1",
        id,
      )
      .toArray()[0];
    if (!row) return { entry: null };
    // The index is outside the chain; trust it only when the body agrees.
    const body = String(row.body);
    if ((JSON.parse(body) as { id?: unknown }).id !== id) return { entry: null };
    return {
      entry: {
        seq: Number(row.seq),
        kind: String(row.kind),
        ref: String(row.ref),
        sha256: String(row.sha256),
        actor: String(row.actor),
        created_at: Number(row.created_at),
        prev_hash: String(row.prev_hash),
        entry_hash: String(row.entry_hash),
        body,
      },
    };
  }

  /** The newest entry of `kind` for each ref (with its canonical body), e.g. each control's latest receipt. */
  async latest(accountId: string, kind: string, refs: string[]): Promise<{ entries: Record<string, LatestEntry> } | LedgerError> {
    const bad = this.bind(accountId);
    if (bad) return bad;
    const out: Record<string, LatestEntry> = {};
    for (const ref of refs) {
      const row = this.sql
        .exec("SELECT seq, created_at, actor, body FROM entries WHERE kind = ? AND ref = ? ORDER BY seq DESC LIMIT 1", kind, ref)
        .toArray()[0];
      if (row) out[ref] = { seq: Number(row.seq), created_at: Number(row.created_at), actor: String(row.actor), body: String(row.body) };
    }
    return { entries: out };
  }
}
