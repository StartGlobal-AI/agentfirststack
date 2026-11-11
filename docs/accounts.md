# Accounts: agents first, humans optional

Agents still get a working API key with one unauthenticated request. Humans can, whenever they
want, sign in with Google to **claim** what their agents created, see it in one dashboard, manage
keys, invite teammates, and connect chat apps (claude.ai, ChatGPT) over OAuth.

Nothing here changes anything for an agent that never involves a person: `/v1/signup`, `afs_`
keys, every service API and every MCP server behave as before.

## Model

```
user (Google identity)  ──<  membership (owner | member)  >──  account = a "project"
                                                                  ├─ api keys (agents, CI, OAuth tokens)
                                                                  ├─ sites       (analytics)
                                                                  ├─ containers  (tags)
                                                                  ├─ inboxes     (mail)
                                                                  └─ replay sites (replay)
```

- An **account** (shown to people as a *project*) is what an API key belongs to. Unchanged.
- A **user** is a person who signed in with Google. A user can belong to many projects (at most
  100); a project can have many users. The first user to claim a project is its owner.
- Anyone holding a project's full-access key already controls it, so a key holder may create
  claim links (that is how the owner gets in). A connected app's OAuth access token is not such a
  key: it expires in 8 hours, so it may use the project but never create API keys or claim links
  (both would outlive it, and survive disconnecting the app). Those calls answer `403
  temporary_credential` with a hint; reads work as usual. `AuthContext` carries `oauthGrantId`
  and `expiresAt` for such tokens (`isTemporaryCredential()`, `assertPermanentKey()` in
  `@afs/shared`).

All of this lives in the shared identity database (`AUTH_DB`, migrations in `site/migrations`),
next to `accounts` and `api_keys`, served by the site Worker at the apex. Code: `site/src/`
(`google.ts`, `session.ts`, `claims.ts`, `dashboard.ts`, `dashboard-frame.ts`,
`analytics-dashboard.ts`, `service-views.ts`, `oauth.ts`, `identity.ts`, `services.ts`,
`cleanup.ts`, `project-deletion.ts`, `email.ts`, `email-messages.ts`).

## Flows

### 1. Google sign-in (`/signin`, `/auth/google`, `/auth/google/callback`)

Standard OpenID Connect authorization code flow with PKCE (S256), `state` and `nonce`.

- `/signin?next=` shows "Sign in with Google" (Google's light rectangular button: official "G",
  self-hosted Google Sans Medium). A signed-out claim page shows the same button, starting
  `/auth/google?next=/claim/<token>`. Without `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`
  it says sign-in isn't configured on this deployment.
- `/auth/google` keeps `state`, `nonce`, the PKCE verifier and `next` in a 10-minute cookie
  (`afs_google`, HttpOnly, Path=/auth/google) and redirects to Google with
  `prompt=select_account`.
- The callback checks `state` (constant-time), exchanges the code server-to-server with the
  client secret and the verifier, and reads the ID token from that direct TLS response. It checks
  `iss`, `aud` (and `azp` with several audiences), `exp`, `iat`, `nonce`, `sub` and
  `email_verified`; no JWKS fetch is needed (OIDC Core 3.1.3.7).
- It upserts the user by Google `sub` and starts a session.

Scopes are `openid email profile` only. Sessions are an opaque random cookie
(`__Host-afs_session`: HttpOnly, Secure, SameSite=Lax, Path=/, no Domain, so no subdomain can
plant or overwrite it; plain-http local dev, which can't set Secure cookies, uses `afs_session`);
only its SHA-256 is stored, and it lasts 30 days, sliding (extended at most once a day). `next`
must be a same-origin path: anything with a scheme, a host, `//`, a backslash or a control
character falls back to `/dashboard`, and the check runs again after URL normalisation
(`/.//evil.example`, `/..//evil.example` and `/%2e//evil.example` all become `//evil.example`).

People-facing pages (`/signin`, `/auth/*`, `/claim/*`, `/dashboard*`, `/oauth/authorize`) redirect
to the `PUBLIC_BASE_URL` host first (www to apex), so cookies and the Google callback always match.

**Local dev and tests:** `GET /auth/dev-login?email=&next=` signs in as any email (user `sub`
`dev:<email>`). It answers exactly like an unknown route unless `DEV_MODE` is `"true"`; the
template sets `DEV_MODE` to `""` and deployments don't change it.

Sign out is `POST /auth/signout` (with CSRF): the session row is deleted and the cookie cleared.

### 2. Claiming a project

- **Claim link from the agent.** `POST /v1/claim-link` with a full-access API key (not an OAuth
  access token) returns
  `{ "url": "https://agentfirststack.com/claim/<token>", "expires_at": ..., "account_id": ..., "next_steps": [...] }`.
  It is also the MCP gateway tool `afs_create_claim_link`, listed only for full-access API keys
  (not for OAuth access tokens, which get `temporary_credential` if they call it anyway).
  - The token is 40 random characters, stored hashed, and lasts 7 days, single use. A project can
    have at most 25 unused links at once.
  - Opening it signed out asks the person to sign in (and comes back), without showing anything
    about the project. Signed in, it shows the project, its sites, containers, inboxes and replay sites, and
    **Claim** (a POST with CSRF). Claiming adds them as owner, or as a member if the project
    already has an owner. A member of an ownerless project who claims becomes its owner.
  - Only the request that marks the link used gets in; if adding the member then fails, the link
    is given back.
- **No other way in.** People never paste keys into the dashboard and can't create empty
  projects there: a project reaches someone's dashboard only through its claim link (or, for chat
  apps, the OAuth consent page, which can also create a new project). The dashboard's "Set up a
  new project" tile is a prompt for the agent, which signs the new project up and sends a link.

### 3. Dashboard (`/dashboard`)

Server-rendered pages in the site Worker, in the landing page's visual language (`dashboard.css`:
square tiles on a 12-column grid, motion that honours `prefers-reduced-motion`). The top bar has a
project switcher (All projects, then each project; switching keeps the tab you're on) and a menu
under your name (Account, Connected apps, Sign out); both are `<details>` menus that work without
JavaScript. A project has six tabs: Overview, Analytics, Tags, Replay, Mail and Settings (General,
API keys, Members). `public/dashboard.js` (CSP `script-src 'self'`) adds Copy buttons and closes the
menus; the projects page, Overview and the four service tabs also load `public/dashboard-app.js` and
`dashboard-app.css`, which draw them from the services' own answers through the read-only data route
(see Routes). Nothing on the service tabs changes anything, apart from Watch (a one-hour replay
player link). Moving between dashboard pages doesn't reload: `dashboard-app.js` fetches the next
page's HTML and swaps the content in (a short crossfade; back and forward work). Pages you've opened
stay alive with their scroll, filters and period, and refresh in place after a minute away. When a
page settles, the project's other tabs are fetched in the background, their views rendered
off-screen so their data is ready, and hovering a link fetches its page. Data answers are shared for
a minute (live counts for 5 seconds); Refresh asks again. Forms still post and load normally:

| Page | What it does |
|---|---|
| `/dashboard` | A card per project (up to 20): its visitors over the last 30 days (a chart and the number) and what it has set up; "Set up a new project" (a setup prompt for the agent, plus the claim-link prompt for projects an agent already made); questions to ask your agent instead. `/dashboard/analytics` redirects here; the owner's deleted projects, with Restore until their purge |
| `/dashboard/projects/:id` | Overview: the last 7 days of each service (visitors, tags fired, sessions recorded, unread emails, each opening its tab); what's set up (the setup check's table, with a prompt that has the owner's agent finish anything missing); where each inbox's email goes (each email, a daily digest or nothing; the owner changes it, `POST /dashboard/projects/:id/inboxes/:inbox/forward`, the mail service's `PATCH /v1/inboxes/:id {forward}` over internal auth); the inventory (each site, container, inbox and replay site opening its tab); prompts (`src/dashboard-prompt.ts`) that have the owner's agent build these screens inside their own app |
| `/dashboard/projects/:id/analytics/:site` | Analytics (`/dashboard/projects/:id/analytics` opens the first site): visitors, revenue, conversion rate, revenue per visitor, bounce rate, session time and visitors online, each with its change on the previous period; visitors (area) and revenue (new and renewal bars) over time with an optional previous-period line; channels (donut), referrers, campaigns, keywords; pages, entry and exit pages, hostnames; countries, regions, cities; browsers, OS, devices (each with a Details table of 100 rows); goals over time, saved funnels and recent visitors; AI and search crawlers by category and bot; a live view (visitors in the last 5 minutes, sources, countries, pages and recent activity, every 10 s) and insights (revenue share, top sources and countries by revenue and conversion rate, time and visits to convert, events that convert, a weekday-by-hour heatmap; for a purchase or any goal). Periods (today, yesterday, 24 hours, 7, 30 and 90 days, month and year to date, 12 months, all, custom, with previous / next and keyboard shortcuts), interval, compare and filters (click any row, or add one) live in the URL |
| `/dashboard/projects/:id/tags[/:container]` | Tags: the live version, tags firing, fired / blocked by consent / errors for 24 hours, 7 or 30 days; every tag's counts (failing and never-fired marked); recent events by status (delivered, failed, pending, logged) and where each went; server-side destinations (credentials never shown); versions with their notes; the pages sending hits |
| `/dashboard/projects/:id/replay[/:site]` | Replay: sessions, pageviews, length, active time, frustration and JS errors over time; sessions (most frustrated first, most recent or longest) with their signals and a Watch button (`POST /dashboard/projects/:id/replay/:site/sessions/:session/watch` with the page's CSRF token in `x-csrf`: the replay service's `POST /v1/sites/:id/links`, one hour); signs of frustration; devices, browsers, countries; JS errors |
| `/dashboard/projects/:id/mail[/:inbox]` | Mail: where the inbox's email goes, its messages newest first (search, older pages) and a reader: sender, recipients, sender verification, extracted codes and links, the text body as plain text (never the HTML). Reading doesn't mark mail read |
| `/dashboard/projects/:id/settings` | Settings, General: rename (also `POST /dashboard/projects/:id/rename`), the project's id, your role and dates, key and member counts; for the owner, Delete project (type its name; `POST /dashboard/projects/:id/delete`) |
| `/dashboard/projects/:id/keys` | Keys (name, prefix, scope, created by, created, last used). The owner creates (shown once) and revokes; members see the list. "Created by" is the person who made a key here, or "An agent (API)" for the signup key and keys from `POST /v1/keys`. Creating one counts against the same per-account cap and rate limits as `POST /v1/keys`. OAuth access tokens are listed under connected apps instead |
| `/dashboard/projects/:id/members` | Members and roles. The owner invites with a claim link (shown once), sees every open invite and claim link (who made it, when it expires; never the token) and revokes them, and removes members; anyone can leave. Removing someone, or leaving, revokes the apps they connected to that project, the API keys they created in the dashboard, and their unused invite links |
| `/dashboard/apps` | Connected apps (OAuth grants): app name, redirect host, project, access, last used; disconnect |
| `/dashboard/account` | Profile, sign out, Emails (updates on or off, the last 10 emails sent), delete my account (type `delete` to confirm) |

- Resource lists come from the services over service bindings with internal auth (below). A
  service that can't be reached shows as unavailable, not empty.
- Every project route checks the membership first; a user who isn't a member gets a 404. Keys and
  invites (create, revoke) also need the owner role; a member gets a 403 that says to ask the
  owner (or, for an ownerless project, to claim it with a claim link, which makes them owner).
- All forms are POST with a CSRF token derived from the session cookie (and a browser `Origin`
  from another site is refused). Pages send `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
  `form-action 'self'`, `Cache-Control: no-store` and `Referrer-Policy: same-origin`. Everything
  shown is HTML-escaped.

### 4. OAuth 2.1 authorization server (for MCP connectors)

What MCP clients expect (MCP authorization spec):

- **Discovery.**
  - `GET /.well-known/oauth-authorization-server` (RFC 8414) lists `issuer`, the endpoints below,
    `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code",
    "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`,
    `token_endpoint_auth_methods_supported: ["none"]`, `scopes_supported: ["*", "read"]`,
    `authorization_response_iss_parameter_supported: true` and `service_documentation`.
  - Protected resource metadata (RFC 9728) on the apex and every service host lists
    `authorization_servers: ["https://agentfirststack.com"]` (`AUTH_ISSUER`, which `pnpm afs`
    sets on every app; the site defaults to its own public URL). A standalone app without
    `AUTH_ISSUER` lists none. The helper is `protectedResourceRoutes()` in `@afs/shared`.
  - Every `/mcp` 401 sends `WWW-Authenticate: Bearer realm="mcp", resource_metadata="<host>/.well-known/oauth-protected-resource/mcp"`
    (plus `error="invalid_token"` when a key was sent but didn't work).
  - Metadata, register, token and revoke send CORS (`Access-Control-Allow-Origin: *`) and answer
    preflights.
- **Dynamic client registration** (RFC 7591, `POST /oauth/register`).
  - Public clients only: whatever `token_endpoint_auth_method` is asked for, the answer is
    `"none"` and no secret is issued.
  - Each `redirect_uris` entry (1 to 10) must be https, or http on `localhost`/`127.0.0.1`, with
    no fragment and no credentials. `grant_types` and `response_types` may only name what's
    supported.
  - Identical registrations (same name and redirect URIs) return the same `client_id`, so retries
    and many users of one app don't pile up clients.
  - New registrations are rate-limited per network: the `SIGNUP_LIMITER` burst limit (keyed
    separately from signup) and `OAUTH_REGISTER_HOURLY_LIMIT` per hour (default 30).
- **Authorize** (`GET /oauth/authorize`):
  - Nothing redirects to a client's `redirect_uri` before a signed-in person has seen the consent
    page (RFC 9700 section 4.11.2): every client registers itself, so a redirect on a bad request
    would make `/oauth/authorize` an open redirector. An unknown `client_id`, a `redirect_uri`
    that isn't exactly registered, and every other problem (`response_type` must be `code`,
    `state` is required, PKCE must be `S256` with a 43-character challenge, `scope` may be `*`
    and/or `read`, a `resource` (RFC 8707) must be on the issuer's host or a subdomain) are shown
    as an error page naming the OAuth error. After consent, on the form post, problems go back to
    the client with `error`, `state` and `iss`.
  - It requires sign-in, then shows a consent page: "*<client name>* wants to use AgentFirstStack",
    the host it will send you back to (and the full redirect URI), and an **Unverified app** label
    on every client: it registered itself and chose its own name. If the name looks like
    Claude/Anthropic or ChatGPT/OpenAI but the redirect host isn't theirs, a warning says so. The
    comparison folds lookalikes first (`nameSkeleton()` in `oauth.ts`: NFKC, accents off,
    Cyrillic/Greek/digit confusables, punctuation and spacing dropped, rn/m, vv/w, l/i), so
    "Сlaude" with a Cyrillic С, "Ｃｌａｕｄｅ", "C l a u d e" and "Cl4ude" are caught too. The
    person picks a project (or creates one) and full or read access; a client that asked only for
    `read` can only get `read`.
  - One person holds at most 50 live connected apps (not revoked, used or created in the last 30
    days); past that the consent post shows a page asking them to disconnect some.
  - Approving (a POST with CSRF, re-validating every parameter and the membership) redirects with
    `code`, `state` and `iss` (RFC 9207). Denying redirects with `error=access_denied`. Codes are
    single use and expire in 10 minutes.
- **Token** (`POST /oauth/token`, form or JSON):
  - `authorization_code` checks the client, the exact `redirect_uri`, the PKCE verifier and
    `resource` first, so someone who saw a code but lacks the verifier can't burn it. Then expiry,
    then it marks the code used (only the request that flips `used_at` gets tokens). A code
    presented again *with a valid verifier* after a successful exchange revokes the grant it
    created; an invalid second presentation is just `invalid_grant`.
  - `refresh_token` rotates the refresh token (`afsr_...`). Refresh tokens last 30 days. Presenting
    a rotated one again revokes the whole grant (every refresh and access token). Each refresh also
    revokes the access tokens issued before it. A refresh may narrow `*` to `read`, never widen. A user who left the project loses the grant.
  - Access tokens are **API keys with an expiry** (`expires_at`, 8 hours) for the chosen project
    and scope, named after the client and linked to the grant (`oauth_grant_id`). Every service
    accepts them unchanged.
- **Revoke** (`POST /oauth/revoke`, RFC 7009) always answers 200. A refresh token revokes its
  whole grant; an access token only itself. Only OAuth-issued keys can be revoked here, and a
  `client_id`, when sent, must match.

A daily cron on the site (03:17 UTC) deletes expired keys, codes, refresh tokens, sessions and
claim links, grants with nothing left that are over a month old, clients nobody authorized
within a month, and `signup_log` rows older than two days (the signup path itself never prunes).

### 5. Services: internal auth for the dashboard

The site calls each service with `x-afs-internal: <INTERNAL_TOKEN>` and `x-afs-account: acct_...`
over service bindings, to `https://<service>.internal/...`. `requireAuth()` accepts that
(constant-time compare, and the account must exist in the identity DB) as a full-access caller for
that account, with key id `internal`, **only when the request URL's host ends in `.internal`**
(`viaServiceBinding()`). The caller of a binding chooses the URL; a request from the internet
can't have that host, because Cloudflare routes public traffic by hostname and `.internal` isn't
a routable domain. So the right token sent from the internet (to the site's `/v1/*` or any
service) is still a 401. A wrong token is a 401, never a fallback to the API key next to it.
`INTERNAL_TOKEN` is a secret shared by the Workers; without it, the headers are ignored and
nothing changes. Anything new that calls a service with internal auth must use an `.internal` URL
(replay already does, for analytics).

Internal calls also never carry a project notice (`project_notices`, read by every service through
`shared/src/notices.ts`; see [architecture.md](architecture.md#identity)) and never mark one shown, so
the dashboard and the setup check reading the services don't use up the agent's daily notice. A
service reads the row and sets `shown_at`, nothing else; after deleting a row in the same isolate,
`forgetNotice(accountId)` drops the 10-minute cache.

### 6. Privacy and deletion

- `/privacy` and `/terms` pages (static, `site/public/`); Google's consent screen needs both URLs.
- We store a signed-in user's Google `sub`, email, name and picture URL, their memberships,
  sessions and OAuth grants (with hashed tokens), and claim links (hashed) until they expire.
- **Delete my account** removes the user, their memberships, sessions, OAuth grants with their
  codes and refresh tokens, and the access tokens those grants issued. As when they leave a
  project, the API keys they created in the dashboard are revoked and their unused invite links
  deleted (otherwise deleting your account would dodge being removed). Projects and their agent
  keys keep working (they belong to the project, not the person); references to the user on the
  remaining key and claim-link rows are cleared. A project left with no members simply becomes
  unclaimed again.
- **Deleting a project** (`src/project-deletion.ts`, migration `0007_project_deletion.sql`) has
  three steps:
  1. **Delete.** The owner deletes it in Settings, General by typing its name, or an unclaimed
     project's own agent calls `DELETE /v1/me {"confirm":"<id>"}` or `afs_delete_project`. Either
     way it needs a full-access permanent key. A claimed project's agent gets `403 owner_required`.
     Deleting sets `accounts.deleted_at`, `deleted_by` (a user id or `agent`) and `purge_after`
     (7 days later), and deletes unused claim links. From then on:
     - `authenticate()` answers `403 project_deleted` for every key and OAuth token.
     - `accountStanding()` reads the project as `{suspended: true, deleted: true}`, so every
       ingest path refuses it within a minute.
     - `internalAuth()` still lets the deployment's own Workers GET and DELETE, but nothing else.
     - It disappears from members' dashboards; its owner sees it under "Deleted projects" with
       Restore and a cleanup prompt.
  2. **Restore.** Until `purge_after`, the owner restores it from the projects page, or the
     operator does with `POST /v1/admin/accounts/:id/restore`.
  3. **Purge.** The site's daily cron (`purgeDeletedProjects`) calls `DELETE /v1/account` on
     analytics, tags, mail and replay over internal auth until each answers `done: true`. Each
     service checks that the project really is deleted (`409 not_deleted` otherwise) and erases
     everything it holds, apart from its bare `accounts` row and fair-use counters. Then the site
     deletes its keys, grants, memberships, claim links, setup state and notice, clears its name
     and email, and sets `purged_at`. If any service fails, nothing in the identity DB is erased,
     and the next run carries on.
  - Mail reserves the project's shared-domain addresses that ever received mail permanently, not
    just for the usual 90 days.

### 7. Fair use for keys and grants

- `MAX_KEYS_PER_ACCOUNT` (default **50** when unset): active API keys per account, not counting
  OAuth access tokens. `UNCLAIMED_MAX_KEYS_PER_ACCOUNT` applies instead to accounts no person has
  claimed. At the cap, `POST /v1/keys` (every app) and the dashboard answer `409 too_many_keys`.
- `KEYS_HOURLY_LIMIT` (off when unset): new keys per account per rolling hour, revoked ones
  included, so create-and-revoke churn counts. Counted in the identity DB, so shared by every app.
- `KEY_LIMITER` (site rate-limit binding, namespace 42041, 10 per minute per account): a burst
  limit on key creation at the apex and in the dashboard.
- `SETUP_LIMITER` (site rate-limit binding, namespace 42042, 30 per minute per account): the setup
  check (`GET /v1/setup`, `afs_check_setup`, the dashboard's project page) reads the services about
  15 times per run.
- `SETUP_TEST_LIMITER` (namespace 42043, 3 per minute per account): the setup test sends a test
  email and test events and runs both `verify`s.
- Connected apps: at most 50 live grants per person (`MAX_GRANTS_PER_USER` in `identity.ts`).

### 8. Operator: suspending an account

`POST /v1/admin/accounts/:id/suspend {"reason": "..."}`, `POST /v1/admin/accounts/:id/unsuspend`
and `GET /v1/admin/accounts/:id` on the site, with `Authorization: Bearer <ADMIN_TOKEN>` only
(constant-time compare; API keys and internal auth don't work; without `ADMIN_TOKEN` they refuse
everyone). Suspending sets `accounts.suspended_at` and `suspended_reason` (migration `0005`):
every key of the account, OAuth tokens included, answers `403 account_suspended` on every service
at once (`authenticate()` reads it on each request), and public ingest stops within a minute (the
per-isolate `accountStanding()` cache). Suspending twice keeps the first time and reason
(`"existing": true`). `pnpm afs suspend <profile> <acct_id> --reason "..."` and `pnpm afs
unsuspend <profile> <acct_id>` call them (see [operations.md](operations.md)).

### 8a. Capability pauses and abuse reports

A strong abuse signal pauses one capability of an account, not the account: `mail.send`,
`mail.inbox_create`, `tags.custom_code`, `replay.share_links`, `analytics.share_links`. The table
`capability_pauses` (migration `0012_abuse.sql`, one row per account and capability) is read by
every service with `capabilityPaused(env, accountId, capability)` from `@afs/shared` (cached a
minute per isolate; nothing paused without the table; fails open on a D1 error), which answers
`capabilityPausedError(pause)`: `403 capability_paused` with the reason and an appeal address.

- **Pausing.** A service calls `requestCapabilityPause(env, {accountId, capability, reason, by,
  until?, details?})`: over its `SITE` service binding that is `POST
  https://site.internal/v1/internal/pauses` (`x-afs-internal: INTERNAL_TOKEN`, `x-afs-account` or
  `account_id`; only over a binding, constant-time), which records it and emails the project's
  people (`capability_paused`, account email) and `OPERATOR_EMAIL` (`operator_pause`) at once.
  Without the binding, or when the site can't be reached, it writes the row itself
  (`notified_at` NULL) and the site's hourly cron sends the emails. Retries are safe: an active
  pause stays as it was (`existing: true`).
- **Lifting** is the operator's: `DELETE /v1/admin/accounts/:id/pauses/:capability`
  (`pnpm afs unpause <profile> <acct_id> <capability>`); the row keeps `lifted_at`, the people get
  `capability_lifted`, and automatic re-pauses of it are skipped (`skipped: "recently_lifted"`) for
  `PAUSE_LIFT_GRACE_HOURS` (default 24). `POST /v1/admin/accounts/:id/pauses {capability, reason,
  until?}` (`pnpm afs pause`) pauses by hand; `GET /v1/admin/pauses` lists those in force.
- **Abuse reports**: `POST /v1/abuse-reports` and the form at `/report-abuse` (no auth, per-network
  limit), MCP `afs_report_abuse`; table `abuse_reports`; `GET /v1/admin/abuse-reports`, `PATCH
  /v1/admin/abuse-reports/:id {status}`. See [operations.md](operations.md), "Abuse handling".

### 9. Emails to people

`src/email.ts` (how) and `src/email-messages.ts` (what), migration `0008_email.sql`. The site
emails signed-in people at their Google address, never an address an agent supplied, from
`NOTIFY_EMAIL_FROM` through the `EMAIL` binding. Without either, nothing is queued.

| Email | When | To |
|---|---|---|
| `welcome` | their first sign-in: how projects work, the prompt that starts one | them |
| `project_claimed` | a claim link made them the owner | them |
| `member_joined` | someone joined through an invite link | the owner |
| `member_removed` | the owner removed them (not when they leave) | them |
| `app_connected` | they connected a chat app over OAuth (client name, its redirect host, access) | them |
| `project_deleted` | the owner deleted it: restore date, cleanup prompt | the owner, and members |
| `project_restored` | the owner restored it | members |
| `purge_soon` | it is erased within a day (hourly cron) | the owner |
| `project_purged` | the purge erased it | the owner |
| `project_suspended`, `project_unsuspended` | the operator suspended or resumed it (never the reason) | the owner |
| `capability_paused`, `capability_lifted` | one capability (sending, inbox creation, custom code, share links) was paused after an abuse signal, with the reason and how to appeal; the operator lifted it | the owner and members |
| `account_deleted` | they deleted their account | them |
| `operator_pause`, `operator_abuse_report` | a capability was paused by a service (with its numbers and the unpause command); a phishing or malware report came in | `OPERATOR_EMAIL` |
| `setup_notice` (updates) | the daily notices found new setup items for a project whose agent ran the check before | the owner |
| `setup_reminder` (updates) | 3 to 14 days after the claim, the last setup check wasn't ready (`setup_state.ready`, migration `0009`) or never ran | the owner, once |
| `site_quiet` (alerts) | daily: an analytics site with steady page views (50+ in a week, on 4+ days) has had none for two whole days, and has no enabled `no_data` alert of its own | the owner and members, once per outage |
| `site_attack` (alerts) | hourly: an analytics site's or tags container's attack protection started or escalated (`attacks` in the service's `GET /v1/usage`: a network over its daily share, or a spike) | the owner and members, once per episode (again if it escalates to under attack) |
| `limit_warning` (alerts) | hourly: a fair-use cap whose limit drops incoming data (`drops_data` in a service's `GET /v1/usage`) is at 80% or reached; a daily one isn't a "near" in its last hour | the owner and members, once a week per cap and level |

- Every email is an `email_outbox` row first, keyed by `dedupe_key` (one per event and person),
  so a retried request or a repeated cron run never sends twice.
  - Request-triggered emails are sent after the response (`waitUntil`).
  - Bulk ones (notices, purge reminders and notices) wait for the hourly cron.
  - A failed send is retried after 15 minutes and 2 hours, then marked `failed`.
- At most `MAX_EMAILS_PER_PERSON_PER_DAY` (default 20) go to one address a day; the rest are
  recorded as `skipped`.
- Rows are deleted after 30 days, and at once when the person deletes their account (the
  `account_deleted` confirmation goes once it is sent).
- Account emails always go out. "Updates" respect `users.email_updates` and "alerts"
  `users.email_alerts` (Account, Emails; migration `0010`). Both carry `List-Unsubscribe` plus
  `List-Unsubscribe-Post` (RFC 8058).
  - The link is `/email/unsubscribe?u=<user>&s=<hmac>` (plus `&c=alerts` for alerts), signed with
    `INTERNAL_TOKEN` for that person and category.
  - Its GET shows a button and its POST turns that category off, so mail scanners that open links
    don't unsubscribe anyone.
- The alerts' checks are `src/project-health.ts`. They read claimed, live projects only (unclaimed
  ones have nobody to tell), oldest check first (`project_health`), and remember what each
  project's people were warned about (`limit_warnings`, kept 30 days). Both tables go when the
  project is erased.
- Account, Emails also lists the last 10 emails sent to the person.

## Routes

| Route | Auth | What |
|---|---|---|
| `POST /v1/claim-link` | full-access API key (not OAuth) | a claim link (also MCP `afs_create_claim_link`) |
| `POST /v1/setup/test`, `GET /v1/setup/test?since=` | write key / any key | the setup test: test traffic through every service, a browser plan, and the check of that visit (MCP `afs_test_setup`, `afs_check_test_visit`; `src/setup-test.ts`) |
| `GET /v1/setup` (records `setup_state`, clears the project's notice) | any API key | the setup check: the project against the full setup, each part with its status and fix (MCP gateway tool `afs_check_setup`; `src/setup-check.ts`) |
| `GET /v1/me`, `PATCH /v1/me {name}` | API key (not read-only to rename) | the project and key; renames the project (every app; MCP gateway tool `afs_update_project`) |
| `DELETE /v1/me {confirm}` | full-access API key (not OAuth), unclaimed project | delete the project (MCP gateway tool `afs_delete_project`; `src/project-deletion.ts`) |
| `GET /v1/usage` | any API key | every service's fair-use caps for the project (each service's own `GET /v1/usage`) and `close_to_limits`, the caps at 80% or more (MCP gateway tool `afs_get_usage`; `src/project-health.ts`) |
| `GET /v1/admin/accounts/:id`, `POST .../suspend`, `POST .../unsuspend` | `ADMIN_TOKEN` | operator suspension |
| `POST /v1/admin/accounts/:id/restore` | `ADMIN_TOKEN` | undo a project deletion before its purge |
| `GET /v1/admin/pauses`, `POST /v1/admin/accounts/:id/pauses`, `DELETE /v1/admin/accounts/:id/pauses/:capability` | `ADMIN_TOKEN` | capability pauses in force, pause by hand, lift (`pnpm afs pause`, `unpause`) |
| `POST /v1/internal/pauses {account_id, capability, reason, paused_by, until?, details?}` | `INTERNAL_TOKEN` over a service binding | a service pauses a capability (`requestCapabilityPause()` in `@afs/shared`) |
| `POST /v1/internal/signups {account_id, service, url}` | `INTERNAL_TOKEN` over a service binding | a service reports a project created on its own host, for the deployment's own analytics (`reportSignup()` in `@afs/shared`; `src/own-analytics.ts`) |
| `POST /v1/abuse-reports {url_or_resource, kind, details, contact?}`, `GET`, `POST /report-abuse` | none (per-network limit) | abuse reports (MCP `afs_report_abuse`); `GET /v1/admin/abuse-reports`, `PATCH /v1/admin/abuse-reports/:id` with `ADMIN_TOKEN` |
| `POST /v1/admin/emails/test {email}` | `ADMIN_TOKEN` | send the welcome email to someone who signed in, now (`pnpm afs email-test`) |
| `GET`, `POST /email/unsubscribe?u=&s=[&c=alerts]` | the signed link | turn off "updates" or "alerts" emails (GET asks, POST does it; mail apps' one-click POST too) |
| `POST /dashboard/account/emails {updates, alerts}` | session + CSRF | turn updates and alerts emails on or off |
| `POST /v1/admin/notices/refresh` | `ADMIN_TOKEN` | write the project notices now (the daily cron does it otherwise) |
| `GET /signin` | none | sign-in page |
| `GET /auth/google`, `GET /auth/google/callback` | none | Google sign-in |
| `GET /auth/dev-login` | `DEV_MODE=true` only | fake sign-in for dev and tests |
| `POST /auth/signout` | session + CSRF | sign out |
| `GET`, `POST /claim/:token` | session (+ CSRF to claim) | claim page |
| `POST /dashboard/projects/:id/delete {confirm}`, `POST /dashboard/projects/:id/restore` | session + CSRF, owner | delete a project (its name typed), restore it within 7 days |
| `GET`, `POST /dashboard/...` | session (+ CSRF; owner for keys and invites) | the pages above, incl. `POST /dashboard/projects/:id/invites/:ref/revoke` |
| `GET /dashboard/projects/:id/data/<service>/<path>` | session, project member | the dashboard views' data: a read-only proxy to the service as the project (internal auth), JSON only (no `format=csv`), errors as JSON (`src/service-views.ts`). GET only, and only these paths. analytics: `rollup`, `sites`, `sites/:site` and its `stats`, `timeseries`, `breakdown`, `realtime`, `insights`, `crawlers`, `goals`, `funnels[/:id]`, `visitors`, `journeys`. tags: `containers`, `containers/:id` and its `tag-stats`, `destinations`, `events`, `versions`, `coverage` (never `install` or a visitor's stored identity). replay: `sites`, `sites/:id` and its `sessions`, `summary`, `errors`, `metrics`. mail: `inboxes`, `inboxes/:id` and its `messages`, `threads`, `messages/:id` (always `html=false`), `threads/:id`, `search` (never raw MIME or attachments) |
| `POST /dashboard/projects/:id/replay/:site/sessions/:session/watch` | session, project member, `x-csrf` | a one-hour replay player link for a session (the replay service's `POST /v1/sites/:id/links`) |
| `GET /.well-known/oauth-authorization-server` | none | RFC 8414 metadata |
| `GET /.well-known/oauth-protected-resource[/mcp]` | none | RFC 9728 metadata (every host) |
| `POST /oauth/register` | none (rate-limited) | RFC 7591 |
| `GET`, `POST /oauth/authorize` | session (+ CSRF to approve) | consent |
| `POST /oauth/token`, `POST /oauth/revoke` | client_id (public) | tokens |

## Schema

`site/migrations/0003_api_key_metadata.sql` adds `api_keys.expires_at`, `oauth_grant_id` and
`created_by_user_id`. `0004_users_oauth.sql` adds `users`, `memberships`, `sessions`,
`claim_links`, `oauth_clients`, `oauth_grants`, `oauth_codes` and `oauth_refresh_tokens`. Every
token, code and session column holds a SHA-256. Each app's own database gets `api_keys.expires_at`
too (`analytics/0004`, `tags/0004`, `mail/0007`), because `authenticate()` selects it in
standalone mode. Then `0005_account_standing.sql` (suspension), `0006_project_notices.sql`
(`setup_state`, `project_notices`), `0007_project_deletion.sql`, `0008_email.sql`
(`email_outbox`, `users.email_updates`), `0009_setup_ready.sql` (`setup_state.ready`, `todo`) and
`0010_alerts.sql` (`users.email_alerts`, the `alerts` outbox category, `project_health`,
`limit_warnings`), `0011_first_party_domains.sql` and `0012_abuse.sql` (`capability_pauses`,
`abuse_reports`).

## Operator setup

1. Google Cloud Console > APIs & Services > OAuth consent screen:
   - External; app name AgentFirstStack.
   - Home page `https://agentfirststack.com`, privacy policy `https://agentfirststack.com/privacy`,
     terms `https://agentfirststack.com/terms`.
   - Scopes `openid`, `email` and `profile` (no app review needed).
2. Credentials > Create OAuth client ID > Web application:
   - Authorised redirect URI `https://agentfirststack.com/auth/google/callback`.
3. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `deploy/<profile>.secrets.json` under
   `site`, add `INTERNAL_TOKEN` at the top level (all apps; `pnpm afs init <profile>` adds one to
   an existing secrets file), and `pnpm afs deploy <profile>`. Migrations are applied before each
   Worker deploys, site first.
