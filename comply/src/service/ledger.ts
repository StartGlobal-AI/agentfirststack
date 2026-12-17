import { type Ctx, ledgerFailure, ledgerStub } from "./context";

const ALGORITHM = {
  body_sha256: "sha256(canonical(body))",
  entry_hash: "sha256(prev_hash ‖ canonical({v, seq, kind, ref, sha256, actor, created_at}))",
  genesis: 'sha256("afs-comply-ledger:v1:" ‖ account_id), the prev_hash of entry 1',
  canonical: "RFC 8785 (JCS): keys sorted, no whitespace",
  hashes: "lowercase hex",
};

/** GET /v1/ledger/head */
export async function ledgerHead(ctx: Ctx) {
  const head = await ledgerStub(ctx).head(ctx.accountId);
  if ("error" in head) ledgerFailure(head);
  return { account_id: ctx.accountId, head };
}

/** GET /v1/ledger/verify: recompute the whole chain from the genesis. */
export async function verifyLedger(ctx: Ctx) {
  const r = await ledgerStub(ctx).verify(ctx.accountId);
  if ("error" in r) ledgerFailure(r);
  return {
    account_id: ctx.accountId,
    ...r,
    algorithm: ALGORITHM,
    checked_at: Date.now(),
    next_steps: r.ok
      ? []
      : [
          `Entry ${r.first_break?.seq} doesn't verify (${r.first_break?.reason}). Entries can't be changed through Comply, so tell your person and the deployment's operator (security@ on the platform's domain, see its SECURITY.md), and don't hand this ledger to an auditor until it's explained.`,
        ],
  };
}
