/**
 * A stand-in for api.github.com and github.com's OAuth endpoint, for the connector's tests. It
 * checks what real GitHub checks: the app's JWT (RS256, signed with the test key, iss = the
 * client id, at most 10 minutes), the client secret on the code exchange, which installations a
 * user can see, and which organization an installation token belongs to.
 */

export const CLIENT_ID = "Iv23comply_test";
export const CLIENT_SECRET = "test-client-secret";

export interface FakeRepo {
  default_branch?: string;
  archived?: boolean;
  /** GET rules/branches/:branch (rules as GitHub returns them). */
  rules?: unknown[];
  /** GET branches/:branch/protection: the body, or a status (404: none, 403: the app can't read it). */
  protection?: unknown;
  alerts?: 204 | 404 | 403;
  fixes?: { enabled: boolean; paused: boolean } | 404 | 403;
  /** Not in the installation: the app gets 404 for it. */
  hidden?: boolean;
}

export interface FakeOrg {
  id: number;
  /** two_factor_requirement_enabled; null = GitHub doesn't show it to the app. */
  twoFactor: boolean | null;
  /** Members listed by filter=2fa_disabled, or 422 (only owners may use the filter). */
  without2fa?: number | 422;
  members: Record<string, "admin" | "member">;
  repos: Record<string, FakeRepo>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export const FULL_RULES = [
  { type: "pull_request", parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } },
  {
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "ci" }], strict_required_status_checks_policy: true },
  },
  { type: "non_fast_forward" },
  { type: "deletion" },
];

export class FakeGitHub {
  orgs: Record<string, FakeOrg> = {};
  /** installation id -> org login */
  installations = new Map<number, string>();
  private nextInstallation = 1000 + Math.floor(Math.random() * 1_000_000);
  /** Every call, "METHOD path". */
  calls: string[] = [];

  constructor(private publicKey: CryptoKey) {}

  install(org: string): number {
    const id = this.nextInstallation++;
    this.installations.set(id, org);
    return id;
  }

  uninstall(org: string) {
    for (const [id, o] of this.installations) if (o === org) this.installations.delete(id);
  }

  private async appAuth(req: Request): Promise<boolean> {
    const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const [h, p, sig] = jwt.split(".");
    if (!h || !p || !sig) return false;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", this.publicKey, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
    const claims = JSON.parse(new TextDecoder().decode(b64url(p))) as { iss: string; iat: number; exp: number };
    return ok && claims.iss === CLIENT_ID && claims.exp - claims.iat <= 600;
  }

  /** The org an installation token is for, if the installation still exists. */
  private tokenOrg(req: Request): string | null {
    const m = (req.headers.get("authorization") ?? "").match(/^Bearer ghs_(\d+)$/);
    return m ? (this.installations.get(Number(m[1])) ?? null) : null;
  }

  private userOf(req: Request): string | null {
    const m = (req.headers.get("authorization") ?? "").match(/^Bearer ghu_([\w-]+)$/);
    return m ? m[1]! : null;
  }

  handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname;
    this.calls.push(`${req.method} ${url.host}${path}${url.search}`);

    if (url.host === "github.com" && path === "/login/oauth/access_token") {
      const q = url.searchParams;
      if (q.get("client_id") !== CLIENT_ID || q.get("client_secret") !== CLIENT_SECRET)
        return json({ error: "incorrect_client_credentials" });
      const login = q.get("code")?.match(/^code-([\w-]+)$/)?.[1];
      return login
        ? json({ access_token: `ghu_${login}`, token_type: "bearer", expires_in: 28800 })
        : json({ error: "bad_verification_code" });
    }
    if (url.host !== "api.github.com") return new Response("not a GitHub host", { status: 599 });

    let m: RegExpMatchArray | null;
    // As the app (JWT).
    if ((m = path.match(/^\/app\/installations\/(\d+)(\/access_tokens)?$/))) {
      if (!(await this.appAuth(req))) return json({ message: "A JSON web token could not be decoded" }, 401);
      const id = Number(m[1]);
      const org = this.installations.get(id);
      if (!org) return json({ message: "Not Found" }, 404);
      if (m[2] && req.method === "POST")
        return json({ token: `ghs_${id}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      return json({
        id,
        account: { login: org, id: this.orgs[org]!.id, type: "Organization" },
        repository_selection: "all",
        permissions: { administration: "read", members: "read", metadata: "read", organization_administration: "read" },
      });
    }
    // As a user (their OAuth token).
    if (path === "/user") {
      const login = this.userOf(req);
      return login ? json({ login, id: login.length * 1000 }) : json({ message: "Requires authentication" }, 401);
    }
    if (path === "/user/installations") {
      const login = this.userOf(req);
      if (!login) return json({ message: "Requires authentication" }, 401);
      const installations = [...this.installations]
        .filter(([, org]) => this.orgs[org]?.members[login])
        .map(([id, org]) => ({ id, account: { login: org, id: this.orgs[org]!.id, type: "Organization" } }));
      return json({ total_count: installations.length, installations });
    }
    // As the installation.
    const tokenOrg = this.tokenOrg(req);
    if (!tokenOrg) return json({ message: "Bad credentials" }, 401);
    const org = this.orgs[tokenOrg]!;
    if ((m = path.match(/^\/orgs\/([\w-]+)\/memberships\/([\w-]+)$/))) {
      if (m[1] !== tokenOrg) return json({ message: "Not Found" }, 404);
      const role = org.members[m[2]!];
      return role ? json({ state: "active", role }) : json({ message: "Not Found" }, 404);
    }
    if ((m = path.match(/^\/orgs\/([\w-]+)$/)))
      return m[1] === tokenOrg
        ? json({
            login: tokenOrg,
            id: org.id,
            billing_email: "billing@example.com",
            ...(org.twoFactor === null ? {} : { two_factor_requirement_enabled: org.twoFactor }),
          })
        : json({ message: "Not Found" }, 404);
    if ((m = path.match(/^\/orgs\/([\w-]+)\/members$/))) {
      if (org.without2fa === 422) return json({ message: "Only owners can use this filter." }, 422);
      return json(Array.from({ length: org.without2fa ?? 0 }, (_, i) => ({ login: `user${i}`, id: i })));
    }
    if ((m = path.match(/^\/repos\/([\w-]+)\/([\w.-]+)(\/.*)?$/))) {
      const repo = m[1] === tokenOrg ? org.repos[`${m[1]}/${m[2]}`] : undefined;
      if (!repo || repo.hidden) return json({ message: "Not Found" }, 404);
      const rest = m[3] ?? "";
      const branch = repo.default_branch ?? "main";
      if (!rest)
        return json({
          full_name: `${m[1]}/${m[2]}`,
          default_branch: branch,
          archived: !!repo.archived,
          visibility: "private",
          private: true,
        });
      if (rest === `/rules/branches/${branch}`) return json(repo.rules ?? []);
      if (rest === `/branches/${branch}/protection`) {
        const p = repo.protection ?? 404;
        return typeof p === "number"
          ? json({ message: p === 404 ? "Branch not protected" : "Resource not accessible by integration" }, p)
          : json(p);
      }
      if (rest === "/vulnerability-alerts") {
        const a = repo.alerts ?? 404;
        return a === 204 ? new Response(null, { status: 204 }) : json({ message: "x" }, a);
      }
      if (rest === "/automated-security-fixes") {
        const f = repo.fixes ?? 404;
        return typeof f === "number" ? json({ message: "x" }, f) : json(f);
      }
    }
    return json({ message: "Not Found" }, 404);
  };
}

/** A fresh RSA key pair for the test app: the PEM (PKCS#8) and the public key the fake GitHub verifies with. */
export async function testAppKey(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const k = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", k.privateKey)) as ArrayBuffer);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
  return { pem, publicKey: k.publicKey };
}
