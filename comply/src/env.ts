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
  /**
   * The deployment's GitHub App (`pnpm afs github-app <profile>` registers it and writes these):
   * id, slug and client id are vars; the client secret and the PEM private key are secrets. All
   * five, or GitHub evidence is unavailable on this deployment.
   */
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}

export type AppEnv = { Bindings: Bindings; Variables: { auth: AuthContext } };

export const VERSION = "0.1.0";
