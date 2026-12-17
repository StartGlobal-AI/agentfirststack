import { type AuthContext, accountStanding, ApiError, capFor, INTERNAL_KEY_ID } from "@afs/shared";
import type { AppendInput, EntryView, LedgerError } from "../do/ledger-do";
import type { Bindings } from "../env";

/** What every service call needs: bindings, the caller's account, and the public base URL. */
export interface Ctx {
  env: Bindings;
  accountId: string;
  /** The caller's credential (an API key, an OAuth access token, or internal auth). */
  auth: AuthContext;
  baseUrl: string;
}

export const ledgerStub = (ctx: Ctx) => ctx.env.LEDGER.get(ctx.env.LEDGER.idFromName(ctx.accountId));

/** The ledger's errors are values; this turns one into an ApiError. */
export function ledgerFailure(e: LedgerError): never {
  const status =
    e.error.code === "daily_limit" ? 429 : e.error.code === "payload_too_large" ? 413 : e.error.code === "bad_request" ? 400 : 500;
  throw new ApiError(status, e.error.code, e.error.message, e.error.hint);
}

/**
 * Who is behind a write, as the ledger records it: the agent's key, the connected app's grant
 * (a person in a chat app), or the platform itself (the dashboard, over internal auth).
 */
export function actorOf(auth: AuthContext): string {
  if (auth.keyId === INTERNAL_KEY_ID) return "internal";
  if (auth.oauthGrantId) return `oauth:${auth.oauthGrantId}`;
  return `key:${auth.keyId}`;
}

const DEFAULT_ENTRIES_PER_DAY = 1000;

/**
 * Append to the project's ledger. Every write to Comply goes through here. The actor is the
 * caller, unless the write is a collector's or a person's (then `actor` names them).
 */
export async function record(ctx: Ctx, entry: Omit<AppendInput, "actor">, actor = actorOf(ctx.auth)): Promise<EntryView> {
  const standing = await accountStanding(ctx.env, ctx.accountId);
  const perDay = capFor(
    ctx.env as unknown as Record<string, unknown>,
    standing,
    "MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY",
    DEFAULT_ENTRIES_PER_DAY,
  );
  const r = await ledgerStub(ctx).append(ctx.accountId, { ...entry, actor }, Number.isFinite(perDay) ? perDay : null);
  if ("error" in r) ledgerFailure(r);
  return r.entry;
}
