# Self-hosting

Every AgentFirstStack service is a Cloudflare Worker. You can run all of them, or just one, in
your own Cloudflare account on your own domain. The same tool deploys the hosted version at
agentfirststack.com, so this path is exercised on every release.

## What you need

- A Cloudflare account on the **Workers Paid** plan. Queues and Email Sending to arbitrary
  recipients need it; everything else runs on Free.
- A domain whose DNS is on Cloudflare (a zone in that account). The landing page and signup go on
  the apex, the services on `analytics.`, `tags.`, `mail.`, `replay.` and `comply.` subdomains, and inboxes
  on the apex (`anything@yourdomain`) unless you set a separate `mail_domain`. Optional extra
  zones: a [user-content domain](#a-user-content-domain-optional) for share pages and a
  [second shared inbox domain](#a-second-shared-inbox-domain-optional).
- Node 22 or newer, pnpm 10 (`corepack enable`), and `wrangler login` done once, or better a
  Cloudflare API token in `CLOUDFLARE_API_TOKEN` (the "Edit Cloudflare Workers" template plus D1
  Edit, Queues Edit, and SSL and Certificates Edit and Zone Read on your zones). The OAuth login
  expires hourly and its refresh token works once, so several wrangler commands running at the
  same time (log tails, a check during a deploy) can leave it logged out; a token doesn't expire.

## Deploy in four commands

```sh
git clone https://github.com/StartGlobal-AI/agentfirststack && cd agentfirststack
pnpm install

# 1. Create the D1 databases, R2 buckets and queues; write deploy/mystack.json and its secrets file
pnpm afs init mystack --domain example.com --account <your-account-id>

# 2. Generate configs, apply D1 migrations, deploy the six Workers, set their secrets
pnpm afs deploy mystack

# 3. Mail only: Email Routing catch-all to the mail Worker + Email Sending for the domain
CLOUDFLARE_API_TOKEN=<token> pnpm afs email mystack

# 4. Prove it works end to end (creates and then deletes a test account's resources)
pnpm afs check mystack
```

`init` is safe to re-run: it reuses resources that already exist and keeps the profile's ids.
`<your-account-id>` is shown by `pnpm exec wrangler whoami` (run it inside any app directory).

The token for step 3 needs, on the mail domain's zone: Zone Read, Zone Settings Edit, Email
Routing Rules Edit and Email Sending Edit. Create it in the dashboard under My Profile > API
Tokens. It is only used for that command and isn't stored.

## Decide who may sign up

Signup is one unauthenticated request by design. Pick the mode in your profile under
`vars.all.SIGNUP_MODE`:

| Mode | Who can create an account |
|---|---|
| `open` | Anyone. Turn on the fair-use vars below if the deployment is public |
| `token` | Callers that send the `SIGNUP_TOKEN` secret (add it to your secrets file) |
| `closed` | Only you, with `Authorization: Bearer <ADMIN_TOKEN>` |

For a private deployment (`token` or `closed`), leave the fair-use vars unset.

## Fair-use vars for public deployments

agentfirststack.com sets all of these (its profile is kept private). All are off when unset. Each
app's `GET /v1/usage` (MCP `get_usage`) shows the ones it enforces, with what an account has used.

| Var | App | Effect |
|---|---|---|
| `SIGNUP_HOURLY_LIMIT` | all | New accounts per network (IPv4 address or IPv6 /48) per hour |
| `MAX_SITES_PER_ACCOUNT` | analytics | Sites per account |
| `MAX_ANNOTATIONS_PER_SITE` / `MAX_FUNNELS_PER_SITE` | analytics | Chart annotations and saved funnels per site |
| `MAX_ITEMS_PER_EVENT` | analytics | Ecommerce items kept per event (default 25) |
| `MAX_EXPORT_ROWS_PER_SITE_PER_DAY` | analytics | Raw events exported per site per day (default 1000000) |
| `MAX_IMPORTED_ROWS_PER_SITE` / `MAX_IMPORTS_PER_SITE` | analytics | Imported GA4 / Plausible rows (default 500000) and files (default 100) per site |
| `MAX_CRAWL_HITS_PER_SITE_PER_DAY` | analytics | Crawler hits counted per site per day (default 100000) |
| `MAX_CRAWL_HITS_PER_ACCOUNT_PER_DAY` / `MAX_CRAWL_HITS_PER_DAY` | analytics | Crawler hits per account and for the whole deployment per day (unset = none) |
| `MAX_BROWSER_USER_PROP_KEYS_PER_SITE` | analytics | User property keys only browsers created (with `browser_user_props`; default 20) |
| `MAX_USER_PROP_KEYS_PER_SITE` | analytics | Distinct user property keys per site (default 50) |
| `MAX_COST_ROWS_PER_SITE` | analytics | Ad spend rows (date x source x campaign) per site (default 50000) |
| `MAX_SEGMENTS_PER_SITE` / `MAX_ALERTS_PER_SITE` / `MAX_ALERT_DESTINATIONS_PER_SITE` / `MAX_REPORTS_PER_SITE` | analytics | Saved segments (default 50), alerts (20), alert destinations (5), scheduled reports (5) per site; each has an `UNCLAIMED_` variant |
| `MAX_ALERT_DELIVERIES_PER_SITE_PER_DAY` / `MAX_ALERT_EMAILS_PER_SITE_PER_DAY` | analytics | Alert, report and test deliveries per site per UTC day (default 100), of which emails (default 10) |
| `MAX_CONTAINERS_PER_ACCOUNT` | tags | Tag containers per account |
| `MAX_INBOXES_PER_ACCOUNT` | mail | Inboxes per account |
| `SHARED_SEND_POLICY=reply_only` | mail | Inboxes on the shared domain may only write to people who wrote to them |
| `SEND_DAILY_LIMIT` | mail | Recipients per account per UTC day |
| `SHARED_RETENTION_DAYS` | mail | Delete shared-domain mail older than this |
| `EXTRA_RESERVED_USERNAMES` | mail | Your brand and role names, on top of the built-in reserved list |
| `MAX_MESSAGES_PER_INBOX` | mail | Messages an inbox may hold; more are rejected at SMTP |
| `MAX_INBOUND_PER_ACCOUNT_PER_DAY` | mail | Inbound messages per account per UTC day |
| `MAX_FORWARDS_PER_ACCOUNT_PER_DAY` | mail | Emails forwarded from inboxes to the project's people per account per UTC day (default 100, `0` = off); never counts toward `SEND_DAILY_LIMIT` |
| `MAX_BLOB_BYTES_PER_ACCOUNT` | mail | Stored mail (raw messages, HTML, attachments) per account; full means inbound is rejected at SMTP (default 1 GiB) |
| `MAX_FEED_EVENTS_PER_DAY` / `MAX_LIST_ENTRIES_PER_ACCOUNT` / `MAX_SCHEDULED_PER_ACCOUNT` / `MAX_INBOX_CLEARS_PER_DAY` / `MAX_ATTACHMENT_TEXT_PER_DAY` | mail | Event-feed rows per account a day (5000), allow/block entries (100), scheduled sends waiting (20), inbox clears a day (off), attachment-to-text conversions a day (20); each has an `UNCLAIMED_` variant |
| `DELIVERY_EVENTS_QUEUE` | mail | Turns on delivery status: the queue your Email Sending event subscriptions publish to (see the mail README, "Delivery status") |
| `MAX_EVENTS_PER_ACCOUNT_PER_DAY` / `MAX_EVENTS_PER_DAY` | tags | Browser hits and backend events per account, and for the whole deployment, per UTC day |
| `PROJECTS_PER_USER_DAILY_LIMIT` | site | New projects one signed-in person may create a day while connecting an app (default 5) |
| `MAX_FIRST_PARTY_DOMAINS_PER_ACCOUNT` | site | First-party domains per project (with `UNCLAIMED_`; see [First-party domains](#first-party-domains-optional)) |
| `OWN_ANALYTICS_ACCOUNT_ID` / `OWN_ANALYTICS_SITE_ID` | site | Your own project (`acct_...`) and analytics site (`site_...`): each signup and project claim is sent there as a server event (`signup` with `props.service` = `platform` for the apex or the service whose host it was made on, `project_claimed`); the services report their signups over their site binding (`SITE` in tags and mail, `SITE_WORKER` in analytics and replay). Off unless both are set |
| `MAX_HEATMAP_IMAGES_PER_SITE_PER_DAY` / `MAX_HEATMAP_IMAGES_PER_ACCOUNT_PER_DAY` / `MAX_PLATFORM_HEATMAP_IMAGES_PER_DAY` | replay | Heatmap images rendered with Browser Rendering per UTC day (on by default: 10 / 30 / 300; cached images are free) |
| `MAX_TAGS_EVENTS_PER_SITE_PER_DAY` | replay | Signals and survey scores sent to a linked tags container per site per day (default 500) |
| `MAX_EVENTS_PER_NETWORK_PER_SITE_PER_DAY` / `MAX_EVENTS_PER_NETWORK_PER_CONTAINER_PER_DAY` | analytics / tags | Attack protection: browser events one network may send a site or container a day; past it they're quarantined (out of reports and the budget, kept 7 days for review, release or purge), not dropped. With `MAX_QUARANTINED_EVENTS_PER_SITE_PER_DAY` / `..._PER_CONTAINER_PER_DAY` capping what's kept, and `UNCLAIMED_` variants. A spike also puts a site under attack for an hour (data-centre networks quarantined, tags holds browser conversions); sites and containers choose `protection: auto, strict or off` |

Some caps are on by default with safe values and only need setting to change them:
`MAX_WEBHOOKS_PER_ACCOUNT` (10), `MAX_DESTINATIONS_PER_CONTAINER` (10),
`MAX_VERSIONS_PER_CONTAINER` (50), `MAX_DRAFT_BYTES` (512 KB), `SQL_MAX_ROWS_READ` (1,000,000),
and for tags `MAX_ENVIRONMENTS_PER_CONTAINER` (5), `MAX_LOOKUPS_PER_CONTAINER` (10),
`MAX_LOOKUP_ROWS` (10,000) and `MAX_LOOKUP_BYTES` (1 MB).

Each app's README lists its full set of vars under "Config".

Rate-limit bindings (in each app's `wrangler.jsonc`, namespaces 42001-42049, counted per Cloudflare
location) cap bursts: ingest per network and per site, signups, key creation, and `READ_LIMITER` on
every app (API-key reads and MCP requests per account; the site's `DASHBOARD_LIMITER` does the same
for signed-in people). Remove a binding to turn its limit off; change `simple.limit` to tune it.

Live analytics needs nothing extra: `GET /v1/sites/:id/realtime/stream` is a WebSocket held by the
site's Durable Object (hibernating, so idle streams cost nothing), and the dashboard opens it through
the site Worker.

Replay's R2 bucket: if you add a lifecycle rule to expire recording chunks, scope it to the prefix
`rsite_` (live chunks are `rsite_<id>/<session>/<seq>`), so starred sessions' playback copies under
`starred/` stay until replay deletes them itself; a second rule may expire `heatmaps/` (cached
heatmap images, re-rendered after a day) after 2 days. Replay binds Browser Rendering as `BROWSER`
for heatmap images (Workers Free includes 10 browser minutes a day, Workers Paid 10 hours a month
then $0.09 an hour); remove the `browser` block from `replay/wrangler.jsonc` to turn them off.

## Run only some services

`pnpm afs deploy mystack analytics` deploys one app. Every app binds the shared identity
database (`AUTH_DB`) and migrates it itself, so a single app works on its own: agents sign up at
`https://analytics.example.com/v1/signup`. Add the others later with the same command; existing
keys keep working because they all read the same identity database.

To run an app completely standalone (keys in its own database), delete the `AUTH_DB` binding
from its `wrangler.jsonc` before deploying. A standalone app has no OAuth server: its RFC 9728
metadata lists none unless you set `AUTH_ISSUER`.

## Update

```sh
git pull && pnpm install
pnpm afs deploy mystack       # applies new migrations first, then deploys
pnpm afs check mystack
```

Migrations are forward-only and additive (see [operations.md](operations.md)), so deploying a
newer version over an older one is safe. Read `CHANGELOG.md` before upgrading across versions.

A release that adds an app (comply was the sixth) needs its resources first: run
`pnpm afs init mystack` again, which creates what's missing (comply's D1 database,
`<prefix>-comply`) and keeps everything else, then deploy. `deploy` runs comply before the site,
because the site binds to it and Cloudflare refuses a binding to a Worker that doesn't exist yet.

## Secrets

`deploy/mystack.secrets.json` is created by `init` and is git-ignored. Back it up outside the
repository.

- `ADMIN_TOKEN`: operator access (signup when closed, admin-only mail features).
- `INTERNAL_TOKEN` (top level, set on all six Workers): lets the site call the services as a
  project over service bindings: the dashboard, the setup check and test, and erasing deleted
  projects. `init` generates it (and adds it to an older secrets file when you re-run it). Without
  it the dashboard and the setup check show the services as unavailable, deleted projects are
  never erased, and a tag container's analytics destination needs an API key.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (site, optional): turn on "Sign in with Google" for
  claim links, the dashboard and OAuth connectors. Put them under `"site"` (or at the top level;
  they only go to the site). See [Sign-in for people](#sign-in-for-people-optional).
- `SALT_SECRET` (analytics): derives the daily salt for cookieless visitor ids.
- `ENCRYPTION_KEY` (analytics, tags, mail, replay): seals stored third-party credentials and webhook
  secrets (analytics: the Stripe webhook signing secret and alert destinations' webhook / Slack
  URLs and signing secrets; without it, connecting Stripe or adding a webhook or Slack
  destination answers 503 and the payments API still works; replay: webhook signing secrets,
  without it creating a replay webhook answers 503 `webhooks_unavailable`). `pnpm afs init` adds a missing one to an older secrets file
  for analytics, tags and mail; for replay add `"replay": {"ENCRYPTION_KEY": "<32 random bytes, base64>"}` to the secrets file
  yourself (`openssl rand -base64 32`).
  **If you lose it, those stored values can't be decrypted**; users have to re-enter them.
- Tags has an optional `ANALYTICS` service binding (to `afs-analytics`, added by `pnpm afs config`).
  With it, a tag container's analytics destination needs no API key: events go over the binding as
  the container's account. Without it, pass an `afs_` key in the destination's credentials.
- Every service has a binding to the site Worker (`SITE` in tags and mail, `SITE_WORKER` in
  analytics and replay, where `SITE` is the Durable Object): mail and tags pause capabilities
  through it, and all four report projects created on their own host, so your own analytics counts
  them. Running one app on its own? Delete that binding from its `wrangler.jsonc`.

`pnpm afs deploy` sets them on every deploy. To change one, edit the file and deploy again.

Analytics alert and report emails (optional): the analytics template carries a `send_email`
binding (`EMAIL`); email destinations also need the var `ALERT_EMAIL_FROM` (under `vars.analytics`
in the profile), an address on a domain onboarded for Cloudflare Email Sending. They only ever go
to the project's members. Without the var, email destinations are refused and webhook and Slack
destinations still work. The analytics template also has a cron (`*/5 * * * *`) for alerts and
reports.

Emails to people (optional): the site template carries a `send_email` binding (`EMAIL`) too.
Set `NOTIFY_EMAIL_FROM` under `vars.site` (for example `"Your Stack <notifications@example.com>"`,
an address on a domain onboarded for Cloudflare Email Sending) and the site emails signed-in
people about their projects: claims, members, connected apps, project deletion and suspension,
and new setup items (see [accounts.md](accounts.md#9-emails-to-people)). They also get alerts: an
analytics site with steady traffic stopped sending page views, a site or container's attack
protection set traffic aside, or a project is close to a fair-use limit that drops data (only the limits you set count; see `GET /v1/usage` on any app). Optional:
`NOTIFY_REPLY_TO`, `MAX_EMAILS_PER_PERSON_PER_DAY` (default 20), and `OPERATOR_EMAIL` for a daily
summary of the deployment to you (new and claimed projects, warnings and attacks, failed emails,
services not answering, capability pauses, abuse reports and reputation checks; `pnpm afs digest
<profile>` sends one now), plus an email for each capability pause and each phishing or malware
report (docs/operations.md, "Abuse handling"). Optional secrets under `site` in the secrets file:
`SAFE_BROWSING_API_KEY` and `SPAMHAUS_DQS_KEY` for the summary's reputation checks. Without the
var nothing is sent. Reserve the sender's username (`EXTRA_RESERVED_USERNAMES` on mail) so nobody can create an
inbox with it. The site's hourly cron (`47 * * * *`) checks usage, sends queued emails and retries.
`DEMO_DASHBOARD_URL` (optional, `vars.site`): a public share link of your own site's analytics
(`POST /v1/sites/:id/share`); the home page then draws it live from `/live/analytics.json`
(aggregates, minus any page or referrer a visitor could write) and `/live` links to it.

## Sign-in for people (optional)

Agents never need it. To let people claim projects, use the dashboard and connect Claude or
ChatGPT over OAuth ([accounts.md](accounts.md)):

1. Google Cloud Console > APIs & Services > OAuth consent screen: External, your app name, home
   page `https://example.com`, privacy policy `https://example.com/privacy`, terms
   `https://example.com/terms`, scopes `openid`, `email`, `profile` (no verification needed for
   these).
2. Credentials > Create OAuth client ID > Web application, with the authorised redirect URI
   `https://example.com/auth/google/callback`.
3. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` under `"site"` in your secrets file and
   `pnpm afs deploy mystack`.

`pnpm afs config` sets `AUTH_ISSUER=https://<domain>` on every app, so each service's RFC 9728
metadata names the site as the OAuth authorization server. The site's daily cron (03:17 UTC)
deletes expired OAuth tokens, codes, sessions and claim links, writes setup notices for projects
whose agent hasn't seen new setup items, and erases deleted projects 7 days after deletion in
every service. The privacy and terms pages in `site/public/` describe the hosted service; edit
them for your deployment.

## First-party domains (optional)

Ad blockers block requests to `analytics.<your domain>`. A first-party domain lets a customer serve
their project's collection from a subdomain of their own site (`edge.shop.com/_a/*`, `/_t/*`,
`/_r/*`) with one CNAME and no server code: `POST https://<domain>/v1/first-party-domains`
(llms.txt, "Serve from the site's own domain"). It runs on Cloudflare for SaaS on your zone; the
site Worker serves the hostnames. Without it the API answers `503 not_configured` and sites use
the path proxy, which needs nothing from you.

1. Turn on Cloudflare for SaaS on the zone (dashboard: SSL/TLS > Custom Hostnames; the plan
   decides how many custom hostnames are included).
2. Create the fallback origin: a DNS record `fp.<domain>` `AAAA 100::`, **proxied** (orange
   cloud). It's originless: no request ever reaches an origin, the site Worker answers them. Set
   it as the zone's fallback origin under Custom Hostnames.
3. Create an API token (My Profile > API Tokens) with, on that zone: **Zone > SSL and
   Certificates > Edit** (custom hostnames) and **Zone > Workers Routes > Edit** (one route
   `<hostname>/*` per first-party domain). Put it in your secrets file under
   `"site": {"CF_SAAS_API_TOKEN": "<token>"}`.
4. Add the zone id under `vars.site.CF_SAAS_ZONE_ID` in your profile and `pnpm afs deploy mystack site`.

`pnpm afs config` derives the other two vars: `CF_SAAS_FALLBACK_HOST` (`fp.<domain>`, the CNAME
target customers are told to use) and `CF_SAAS_WORKER` (the site Worker's name, which the routes
point at); set them under `vars.site` to change them. Fair use: `MAX_FIRST_PARTY_DOMAINS_PER_ACCOUNT`
(and `UNCLAIMED_MAX_FIRST_PARTY_DOMAINS_PER_ACCOUNT`). For each hostname the site creates a custom
hostname (HTTP DCV, issued once the customer's CNAME is live) and the Worker route, and deletes
both when the hostname is removed or its project is erased. The site Worker forwards
`<hostname>/_a/*`, `/_t/*` and `/_r/*` to the services over their bindings with the visitor's IP
and geo and `INTERNAL_TOKEN` (so it must be set on every Worker); anything else on such a host is
a 404.

**Deploys remove those routes.** `wrangler deploy` replaces the site Worker's routes with the list in
its config (one `PUT` of the whole list), and the per-hostname routes are made at runtime, so every
site deploy that doesn't list them drops them and the domains answer 522. `pnpm afs deploy <profile>
site` lists them: just before the deploy it reads the domains from the identity database and adds
each one's route (`<hostname>/*` on the SaaS zone) to the site's deploy config, so the `PUT` keeps
them and there's no gap. Right after, it puts back anything still missing, such as a domain added
while the deploy ran (`POST /v1/admin/first-party-domains/repair` with `ADMIN_TOKEN`, which says
what it restored). The site's hourly cron repairs them too, and a project's setup check repairs its
own and says so in `analytics.first_party`. If you deploy the site another way, call the repair
endpoint afterwards.

## A user-content domain (optional)

Replay's share player and analytics' public dashboards show content your customers control
(recorded pages, visitor-sent paths and referrers). Give them a domain of their own, so nothing
there shares a cookie or an origin with your platform's domain (and a phishing report against a
share link isn't a report against your main domain):

1. A second zone in the same account, e.g. `usercontent-example.com` (a domain of its own, not a
   subdomain of yours).
2. On it, a DNS record for the apex: `AAAA @ 100::`, **proxied** (originless: the Workers answer).
   Turn on SSL/TLS > Edge Certificates > Always Use HTTPS.
3. In your profile, `"user_content_domain": "usercontent-example.com"`, then
   `pnpm afs deploy mystack analytics replay site`. `pnpm afs config` adds the Worker routes
   `<domain>/a/*` (analytics), `<domain>/r/*` (replay) and `<domain>/*` (the site, for the rest of
   the host: a page saying what the domain is and where to report a page, a robots.txt, and 404 for
   everything else; the more specific route wins) to their deploy configs and sets their
   `USER_CONTENT_BASE_URL` to `https://<domain>`. Don't add the routes in the dashboard instead:
   `wrangler deploy` replaces a Worker's routes with the ones in its config.
4. `pnpm afs check mystack` checks that both paths reach their Worker, that the root page answers
   and that the host serves no API.

New share links then point there; a valid old link (`replay.<domain>/play/...`,
`analytics.<domain>/share/...`) answers 301 to its new URL. Those Workers serve only the share pages
on that host. Without the field everything stays on the service hosts.

## GitHub evidence for comply (optional)

Comply reads a customer's GitHub organization through a GitHub App that your deployment owns:
read-only (organization administration, members, repository administration and metadata), no
webhooks, installable by any organization. Without one, comply's GitHub controls say
`unavailable` and `POST /v1/sources` answers `503 not_configured`.

1. `pnpm afs github-app mystack --org <your-github-org>` prints a localhost address. Open it in a
   browser signed in to GitHub as an owner of that organization (leave out `--org` to register it
   under your own account), confirm on GitHub, and come back to the terminal. GitHub App names are
   unique across GitHub: the default is `Comply <your domain>`; pass `--name` for another.
2. It writes `vars.comply` (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`) into
   `deploy/mystack.json` and `comply.GITHUB_APP_CLIENT_SECRET` and `comply.GITHUB_APP_PRIVATE_KEY` into
   the secrets file. Back the secrets file up.
3. `pnpm afs deploy mystack comply`, then `pnpm afs check mystack`, which checks all five values
   arrived.

To register it by hand instead (github.com, Settings, Developer settings, GitHub Apps, New): homepage
`https://comply.<domain>`; callback URL `https://comply.<domain>/github/callback`; setup URL
`https://comply.<domain>/github/setup`; "Request user authorization during installation" off;
webhook off; the four read permissions above; "Any account" can install it. Then put the app's
id, slug and client id in `vars.comply`, a client secret and a private key (the PEM GitHub
downloads) in the secrets file's `comply` block, and deploy comply.

Comply never stores a GitHub token: each collection mints a one-hour installation token with the
private key. To rotate the key, generate a new one in the app's settings, replace
`GITHUB_APP_PRIVATE_KEY`, deploy comply, then delete the old key on GitHub.

## A second shared inbox domain (optional)

Inboxes on your apex share its email reputation. To move new shared inboxes to a domain of their
own (inboxes already on `mail_domain` keep working exactly as before):

1. A zone for it in the same account (its apex). `"shared_inbox_domain": "inbox-example.com"` in
   your profile.
2. `CLOUDFLARE_API_TOKEN=<token> pnpm afs email mystack` (the token also needs those permissions
   on this zone): Email Routing on and the catch-all to the mail Worker, and Email Sending
   onboarded, for both shared domains. Or in the dashboard: Email Routing > catch-all "Send to a
   Worker: <prefix>-mail"; Email Sending > Onboard Domain.
3. `pnpm afs deploy mystack mail`. New inboxes go on the new domain and receive at once. Sending
   from them to outside addresses answers `503 domain_not_onboarded` until step 4.
4. Once `wrangler email sending dns get inbox-example.com` shows the sending records verified, set
   `vars.mail.SHARED_SENDING_DOMAINS` to both domains (`"example.com,inbox-example.com"`) and deploy
   mail again. With delivery status on, add the new domain's event subscription (mail README).

## Remove a deployment

```sh
cd analytics && pnpm exec wrangler delete -c wrangler.deploy.json   # repeat per app
```

Then delete the D1 databases, R2 buckets and queues named in your profile (`<prefix>-*`) from the
dashboard or with `wrangler d1 delete`, `wrangler r2 bucket delete` and `wrangler queues delete`.
