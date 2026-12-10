import type { AuthBindings, AuthContext } from "@afs/shared";
import type { LedgerDO } from "./do/ledger-do";

/** Bindings, vars and secrets (see wrangler.jsonc and .dev.vars.example). */
export interface Bindings extends AuthBindings {
  DB: D1Database;
  /** One ledger per project (idFromName(account_id)). */
  LEDGER: DurableObjectNamespace<LedgerDO>;
  /** The site Worker (service binding): new projects created here are reported to it (own analytics). */
  SITE_WORKER?: Fetcher;
  PUBLIC_BASE_URL?: string;
  SIGNUP_MODE?: string;
  SIGNUP_TOKEN?: string;
  ADMIN_TOKEN?: string;
  /** "true" in local dev and tests only. */
  DEV_MODE?: string;
  /**
   * Ledger entries a project may write per UTC day (default 1000; capFor(), so UNCLAIMED_ too).
   * Every write to Comply is an entry, so this bounds what one project can store a day.
   */
  MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY?: string;
}

export type AppEnv = { Bindings: Bindings; Variables: { auth: AuthContext } };

export const VERSION = "0.1.0";
