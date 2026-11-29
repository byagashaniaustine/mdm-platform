# Device Financing Console — Zoho MDM + Fineract + Malipopay

Multi-enterprise console for **device-financed lending**: a borrower's loan state in **Fineract** drives device policy on **Zoho / ManageEngine MDM Cloud**, with collections reconciled through **Malipopay**. Built from `MDM_Dev_Guide.pdf`, `FINERACT.md`, `LOAN_DEVICE_AUTOMATION.md`, and the Malipopay integration packet.

- **Backend:** Deno + Hono, function-based modules (no classes)
- **Frontend:** plain HTML, CSS and ES-module JavaScript (no framework, no build step)
- **Database:** Supabase (PostgreSQL) — `database/schema.sql` + sequential migrations
- **Zoho:** OAuth 2.0 per enterprise, REST calls to `https://mdm.manageengine.<dc>/api/v1/mdm`
- **Fineract:** HTTP Basic + tenant header against `istore.lms.bsa.ai` (CE 1.15)
- **Malipopay:** `apiToken` header against `core-prod.malipopay.co.tz`, HMAC-signed webhooks

## What it does

The phone is the collateral. A customer buys a handset on credit; while they repay, the device is managed. If they fall behind, the device escalates through **reminder → restriction → kiosk → lock**. When they pay, it is released instantly.

| Capability | Where |
|---|---|
| Register an enterprise + admin, OTP sign-in | `POST /api/auth/register`, `/otp`, `/verify` |
| Connect Zoho (OAuth or Self Client) | Settings → *Connect with Zoho* |
| Catalogue devices, groups, profiles, announcements | Devices / Groups / Profiles / Announcements pages |
| Create a Fineract loan against a client + device | Loans → *New loan* → `POST /api/loans/create` |
| Link device ↔ loan and disburse | `POST /api/loans/:loanId/link-and-disburse` |
| Fineract disburses / repays → tier transitions automatically | `routes/fineract.ts` webhook + `services/bridge/automation.ts` |
| Malipopay collection → Fineract repayment → tier release | `routes/malipo.ts` webhook + `services/malipo_sync.ts` reconciler |
| Daily evaluator for DPD-driven tier moves | `worker.ts` + `services/bridge/automation.ts#dailyTick` |
| Kill-switch (owner) to freeze all automation | `POST /api/automation/kill-switch` |
| Device-level audit of every tier change | Activity + `apply_jobs` log |
| Announcements, monitoring, alerts, locations, geofences | unchanged from MDM core |

> Zoho, Fineract, and Malipopay accounts are provisioned outside this console. Connect them here; everything after that is automated.

## The three systems (plus one)

| System | Source of truth for | Role |
|---|---|---|
| **Fineract** (`istore.lms.bsa.ai`) | the **loan** — product, due date, DPD, paid/closed | emits webhooks + answers reads; never talks to a device |
| **MDM Console** (this repo) | **policy** — loan-state → tier mapping, command queue, confirmations, audit | the brain; decides and orchestrates |
| **Zoho MDM** | the **device** — enrollment, group membership, command delivery | applies profiles / commands; the Console reads it back to confirm |
| **Malipopay** (v2) | **cash** — mobile-money and bank collections | emits webhooks on paid collections; reconciled into Fineract repayments |

The Console **decides** from Fineract state and **writes** to Zoho, then **reads Zoho back** to confirm. Malipopay inflows become Fineract repayments, which trigger tier releases through the same bridge.

## Tier model

Five groups per platform (`android` / `ios`). A device occupies exactly one at a time:

```
UNDISBURSED → DISBURSED → DUE_2D → OVERDUE_2D → LOCKED
                                                   │
                                                   └─► RELEASED → DISBURSED
```

### Per-tier policy

| Tier | Trigger | Android (company-owned) | iPhone (supervised) |
|---|---|---|---|
| `UNDISBURSED` | enrolled, no loan | baseline, full use | baseline, full use |
| `DISBURSED` | loan disbursed | full use | full use |
| `DUE_2D` | T − 2 days before due | reminder announcement | reminder announcement |
| `OVERDUE_2D` | DPD ≥ k_soft | payment-only kiosk + block installs | restrictions (block installs); optional early lock |
| `LOCKED` | DPD ≥ L | `lock_device` + "Pay now" | `lock_device` + "Pay now" |
| `RELEASED` | loan closed | exit kiosk, drop restrictions, unlock | drop restrictions, unlock |

### Per-product thresholds

Fineract runs three TZS single-balloon micro-loans (one repayment, one due date):

| Product | Term | Interest / term | DUE_2D | OVERDUE_2D (k_soft) | LOCKED (L) |
|---|---:|---:|---|---|---|
| 7-Day Loan | 7 d | 12% | T − 2 | DPD 2 | DPD 5 |
| 14-Day Loan | 14 d | 15% | T − 2 | DPD 2 | DPD 8 |
| 28-Day Loan | 28 d | 18% | T − 2 | DPD 2 | DPD 15 |

Thresholds live in `services/bridge/tiers.ts`, next to the tier engine, not scattered through Fineract. `L = 3` is the active disbursement-flow default; change in one place.

## Architecture

```mermaid
flowchart LR
  U[Admin browser<br/>frontend/] -- "HTTPS, session cookie,<br/>x-mdm-request header" --> B[Hono API<br/>backend/app.ts]
  B -- "read / write<br/>(service role)" --> DB[(Supabase Postgres)]
  B -- "OAuth access token" --> Z[Zoho MDM Cloud API]
  B -- "Basic + tenant header" --> F[Fineract]
  B -- "apiToken header" --> M[Malipopay v2]
  W[Worker<br/>backend/worker.ts] -- "sync, apply queue,<br/>malipo_sync, daily tick" --> Z
  W --> DB
  W --> F
  F -- "webhook: disbursed / repaid / closed" --> B
  M -- "webhook: collection paid" --> B
  Z -- "push" --> D[Devices]
```

- **Zoho = source of truth for device state**; the worker syncs every 15 min (and on *Sync now*). Writes go Zoho-first, DB after.
- **Fineract = source of truth for loan state**; webhooks are the push path, the daily tick is the time path. Both land in the same reconciler.
- **Malipopay = source of truth for cash**; `services/malipo_sync.ts` periodically lifts references from Fineract's `note` / `externalId` to tie payments back to loans.
- Every change is an **event**: written first, executed, retried, visible in the logs.

## Data model (ER, lending extensions)

```mermaid
erDiagram
  enterprises ||--o{ admins : has
  enterprises ||--|| zoho_connections : "zoho keys"
  enterprises ||--o{ devices : has
  enterprises ||--o{ groups : has
  enterprises ||--o{ profiles : has
  enterprises ||--o{ announcements : has
  enterprises ||--o{ events : has
  enterprises ||--o{ loan_links : has
  enterprises ||--o{ loan_drafts : has
  enterprises ||--o{ apply_jobs : has
  enterprises ||--o{ sim_callbacks : has
  devices ||--o{ loan_links : "financed by"
  loan_links ||--o{ apply_jobs : "tier changes"
  loan_links ||--o{ events : ""
  devices ||--|| device_tier_observed : "last-known tier"
```

Loan-automation migrations (`012_loan_automation.sql` → `026_loan_malipo_reference.sql`) add:

| Table | Purpose |
|---|---|
| `loan_links` | device ↔ Fineract-loan link; one active link per device (unique partial index) |
| `loan_drafts` | half-finished loan creation (client, product, device, mobile, email) |
| `apply_jobs` | tier-apply job queue; one row per desired tier change |
| `sim_callbacks` | mock/dev tool: queued Fineract events the sim will fire back |
| `device_tier_observed` | last-known tier per device (for the UI + idempotency) |
| `group_sync_hints` | post-apply hot resync queue for Zoho group membership |
| `tier_announcements` | per-tier reminder announcement IDs |
| `automation_defaults` | per-enterprise thresholds, kill-switch, defaults |
| `worker_state` | last run / next run timestamps for periodic jobs |

## Event state machine

Unchanged from MDM core — every device-facing action is an `event`:

```mermaid
stateDiagram-v2
  [*] --> awaiting_confirmation: wipe / passcode actions
  [*] --> requested
  awaiting_confirmation --> requested: device name + emailed code
  awaiting_confirmation --> cancelled: expired / cancelled
  requested --> sent: Zoho accepted (commands)
  requested --> succeeded: Zoho done (groups, profiles…)
  requested --> requested: retryable error, backoff 30s→30min
  requested --> dead: retries exhausted (backlog)
  requested --> failed: non-retryable error
  sent --> acknowledged: device picked it up
  sent --> succeeded
  acknowledged --> succeeded
  sent --> failed
  dead --> requested: manual retry
```

- **Idempotency:** the browser sends an `Idempotency-Key` per user action; a repeat returns the original event. The bridge's `apply_jobs` are keyed per `(loan, desired_tier)` so re-firing a webhook never double-applies.
- **Writes are not auto-retried inside the HTTP call** — retries run through the queue.
- **Two-step confirmation** still applies to `complete_wipe`, `corporate_wipe`, `reset_passcode`, `clear_passcode`.
- **Acknowledgement:** after `sent`, the worker polls `/devices/{id}/commandhistory` with growing intervals.

## Loan lifecycle (happy path)

```mermaid
sequenceDiagram
  participant Admin
  participant Console
  participant Fineract
  participant Zoho
  participant Malipopay as Malipopay (later)
  Admin->>Console: POST /api/loans/create (client, product, device)
  Console->>Fineract: POST /loans
  Fineract-->>Console: loanId
  Admin->>Console: POST /api/loans/:id/link-and-disburse
  Console->>Fineract: POST /loans/:id?command=approve + disburse
  Fineract-->>Console: webhook: disbursed
  Console->>Console: tier = DISBURSED → enqueue apply_job
  Console->>Zoho: move device to "disbursed" group<br/>+ assign profile + send reminder opt
  Note over Fineract: due date arrives
  Fineract-->>Console: daily tick: DPD crosses L
  Console->>Zoho: move device to "locked" group<br/>+ lock_device
  Malipopay-->>Console: webhook: collection paid
  Console->>Fineract: POST /loans/:id/transactions?command=repayment
  Fineract-->>Console: webhook: closed
  Console->>Zoho: move to "released" → "disbursed"<br/>+ unlock
```

## Security

| Concern | Implementation |
|---|---|
| Zoho / Fineract / Malipopay secrets | AES-256-GCM encrypted (`ENCRYPTION_KEY`), decrypted only in memory |
| Admin login | Passwordless OTP, 10-min expiry, 5 attempts, 5 codes / 15 min, stored as HMAC |
| Session keys | 256-bit random token, `HttpOnly; SameSite=Strict`, only SHA-256 stored, revocable |
| CSRF | SameSite=Strict + mandatory `x-mdm-request` header on every write |
| Tenant isolation | Every query filters by the session's `enterprise_id` |
| Roles | `owner` (Zoho connect, kill-switch, wipes) · `admin` (groups, profiles, loans, commands) · `viewer` (read-only, IMEI/serial masked) |
| Webhook verification | Fineract: shared secret header. Malipopay: HMAC via `X-Malipopay-Signature` with `MALIPOPAY_WEBHOOK_SECRET` |
| Personal data | IMEI/serial masked for viewers; location fetched live, never stored, every view audited |
| OAuth redirect | single-use `state` (10 min), Zoho data-centre allow-list |
| Browser hardening | strict CSP, frame-ancestors none, no innerHTML with data |
| Database | RLS enabled on all tables with no policies → the public anon key reads nothing |
| Automation guards | blast-radius, fresh-payment recheck, financed-enrolled-only, kill-switch, idempotency (`services/bridge/guards`) |

Under Tanzania's Personal Data Protection Act (2022), tell employees what is collected and agree a retention period for `events`, `sync_runs`, `apply_jobs`, and `device_locations`.

## Setup

1. **Supabase:** create a project → SQL editor → run `database/schema.sql`, then every `database/0XX_*.sql` in ascending order.
2. **Zoho client** (api-console.zoho.com): *Server-based Applications* client, redirect URI `http://localhost:8000/api/zoho/callback` (your `APP_URL` + `/api/zoho/callback`). Each enterprise can instead use its own *Self Client* from Settings.
3. **Fineract:** confirm `FINERACT_BASE_URL`, `FINERACT_TENANT`, `FINERACT_USER`, `FINERACT_PASSWORD`, and `FINERACT_WEBHOOK_SECRET`. Register the webhook at `POST {APP_URL}/api/fineract/hooks` (hook ID 15 on the live instance).
4. **Malipopay:** set `MALIPOPAY_API_KEY` and `MALIPOPAY_WEBHOOK_SECRET`. Register the webhook at `POST {APP_URL}/api/malipo/hooks`.
5. **Environment:** `cp .env.example .env`, fill it in; `deno task keygen` twice for `ENCRYPTION_KEY` and `HASH_PEPPER`.
6. **Run:** `deno task dev` → open http://localhost:8000. With `MAIL_PROVIDER=console`, OTP codes print to the terminal.
7. Register the enterprise → sign in → Settings → *Connect with Zoho* → *Sync now* → *Loans* → *New loan*.
8. **Production:** `APP_ENV=production`, HTTPS, `MAIL_PROVIDER=zeptomail` (or `resend`), and run `deno task worker` as a separate process (`RUN_WORKER_INLINE=false`).

Tasks: `deno task dev | start | worker | check | test | keygen`.

## API

All responses are `{ "data": … }` or `{ "error": { "code", "message", "retryable" } }`. Operations return **200** when finished and **202** when queued, waiting for a device, or awaiting confirmation.

### Core MDM

| Method & path | Role | Purpose |
|---|---|---|
| `POST /api/auth/register` · `/otp` · `/verify` · `/logout`, `GET /api/auth/me` | public / any | Enterprise + admin, OTP sign-in |
| `GET /api/admins`, `POST /api/admins` | admin / owner | List / invite admins |
| `GET /api/zoho/status`, `POST /api/zoho/connect`, `GET /api/zoho/callback`, `POST /api/zoho/self-client`, `/test`, `/disconnect` | owner | Zoho connection |
| `GET /api/overview`, `POST /api/sync`, `GET /api/sync-runs` | any / admin | Counters, sync |
| `GET /api/devices`, `GET /api/devices/:id`, `/:id/history`, `/:id/location`, `GET /api/devices/actions` | any / admin | Inventory and Zoho history |
| `POST /api/commands`, `POST /api/commands/:id/confirm` | admin (wipe: owner) | Device actions |
| `GET/POST /api/groups`, `GET/DELETE /api/groups/:id`, `POST /api/groups/:id/devices`, `DELETE /api/groups/:id/devices/:deviceId`, `POST /api/groups/:id/profiles`, `POST /api/groups/:id/profiles/remove` | admin | Groups, membership, profile association |
| `GET /api/profiles/catalog`, `GET/POST /api/profiles`, `POST /api/profiles/:id/policies`, `/:id/publish`, `DELETE /api/profiles/:id` | admin | Profiles |
| `GET /api/apps` | any | Zoho app repository (kiosk picker) |
| `GET/POST /api/announcements`, `POST /:id/send`, `GET /:id/status`, `DELETE /:id` | admin | Announcements |
| `GET /api/events`, `/backlog`, `/:id`, `POST /:id/retry`, `/:id/cancel` | any / admin | Logs, history, backlog |
| `GET/PUT /api/monitoring/settings`, `GET /api/monitoring/rules`, `PUT /api/monitoring/rules/:key`, `POST /api/monitoring/scan`, `GET /api/monitoring/zoho-compliance` | any / owner / admin | Monitoring settings, alert rules |
| `GET /api/alerts`, `POST /api/alerts/:id/acknowledge`, `POST /api/alerts/:id/resolve` | any / admin | Alerts |
| `GET /api/locations/latest`, `GET /api/locations/device/:id?hours=`, `GET/POST /api/locations/geofences`, `PATCH/DELETE /api/locations/geofences/:id` | admin | Locations (audited) and geofences |

### Lending & automation

| Method & path | Role | Purpose |
|---|---|---|
| `GET /api/loans/pending` | any | Drafts awaiting a device |
| `GET /api/loans/available-devices` | any | Devices eligible to be financed |
| `GET /api/loans/all` | any | Loan tracking list (with DPD + tier) |
| `GET /api/loans/:loanId/detail` | any | Loan, device, borrower, tier history |
| `GET /api/loans/clients`, `GET /api/loans/products` | admin | Fineract lookup for the create form |
| `POST /api/loans/create` | admin | Create a Fineract loan (optionally with a new borrower) |
| `POST /api/loans/:loanId/link-and-disburse` | admin | Link device ↔ loan, approve + disburse in Fineract |
| `POST /api/fineract/hooks` | public (signed) | Fineract webhook ingress (disbursed / repaid / closed) |
| `POST /api/malipo/hooks` | public (signed) | Malipopay webhook ingress (collection paid) |
| `GET /api/automation/settings`, `PUT /api/automation/settings` | any / owner | Thresholds, defaults |
| `POST /api/automation/kill-switch` | owner | Freeze all automation |
| `GET /api/automation/runs`, `GET /api/automation/devices`, `GET /api/automation/health` | any | Observability |
| `POST /api/automation/tick`, `/onevent`, `/bootstrap`, `/apply`, `/sweep` | admin | Manual triggers for the bridge |
| `GET /api/apply-jobs/:id` | any | Status of a single tier-apply job |

## Project layout

```
database/
  schema.sql                       core tables, FKs, enums, indexes, RLS, error codes
  002_monitoring.sql               monitoring, alerts, locations, geofences
  003_passwords.sql · 003_profile_group_sync.sql
  004_zoho_ids_as_text.sql · 005_zoho_catalogs.sql · 006_device_contact.sql
  007_device_admin_mode.sql · 008_safety_and_leases.sql · 009_device_knox.sql
  010_invite_links.sql · 011_profile_purpose_values.sql
  012_loan_automation.sql          loan_links, apply_jobs, tier_announcements, defaults
  013_tier_announcements.sql · 014_automation_defaults.sql · 015_worker_state.sql
  016_apply_jobs.sql · 017_device_tier_observed.sql · 018_sim_callbacks.sql
  019_group_sync_hints.sql · 020_loan_links_client.sql
  021_loan_links_unique_active.sql · 022_close_orphan_sim_loan_links.sql
  023_loan_drafts.sql · 024_loan_drafts_client_email.sql
  025_loan_client_mobile.sql · 026_loan_malipo_reference.sql
backend/
  main.ts  worker.ts  app.ts  config.ts
  lib/           errors (codes + messages), crypto, db, lease, log, validate
  zoho/          client (tokens, retries, pagination), api, payloads
  services/
    auth · zoho-connect · events · commands · groups · profiles · announcements
    sync · lookup · mail · monitoring · security-scan · locations
    loans                           loan tracking, Fineract-backed create flow
    malipo · malipo_sync · malipo_retries    Malipopay client + reconciler
    sim_callbacks                   dev/demo sim; dropped-in by Fineract in prod
    group_sync_hints                hot resync of Zoho group membership
    bridge/
      fineract.ts                   Fineract REST client (auth, loan reads, DPD)
      link.ts                       device ↔ loan lookup
      tiers.ts                      pure tier engine (loan, product, today) → Tier
      policy.ts                     Tier + platform → { groupKey, events[] }
      apply.ts                      write one apply_job's commands to Zoho
      apply_queue.ts                dequeue + drive apply_jobs
      reconcile.ts                  desired-vs-actual convergence
      automation.ts                 orchestration: onEvent(), dailyTick()
  middleware/    auth (session, roles, CSRF, rate limit, idempotency)
  routes/        one file per area (fineract, malipo, automation, loans, …)
  tests/         unit tests (no DB needed)
frontend/
  index.html  styles.css  js/api.js  js/ui.js  js/app.js
  js/views/    overview · devices · groups · profiles · announcements
               activity · alerts · locations · monitoring-settings
               settings · loans
```

## Monitoring

Run `database/002_monitoring.sql` once. The worker then:

- **Security scan** (every sync interval, per device): reads `security`, `network` and last-contact from Zoho, stores a snapshot in `device_snapshots`, raises or **auto-resolves** alerts.
- **Location polling** (only if the owner turned tracking on): corporate devices only, every N minutes, optionally only in working hours (enterprise timezone), stored in `device_locations`, **purged after the retention period** (default 30 days). Geofences are evaluated on the newest point.
- **Admin activity**: failed sign-in bursts, sign-ins from new IPs, wipe-confirmation brute force.

| Rule | Severity | Trigger | Auto-action options |
|---|---|---|---|
| `device_rooted` | critical | Zoho reports the device rooted / jailbroken | lock, lost mode, alarm |
| `passcode_missing` | warning | No screen lock | lock |
| `passcode_noncompliant` | warning | Passcode below the profile | — |
| `storage_unencrypted` | info (off) | Storage encryption off | — |
| `device_offline` | warning | No contact for `offline_hours` (48 h) | — |
| `device_unenrolled` | critical | Device disappears from Zoho (reset / unenrolled) | — |
| `data_spike` | warning | Mobile data per hour > `data_spike_factor` × normal | — |
| `geofence_exit` | warning | Outside every allowed fence that applies | lock, lost mode, alarm |
| `geofence_restricted` | critical | Inside a restricted fence | lock, lost mode, alarm |
| `admin_failed_logins` | warning | ≥ 5 wrong sign-in codes in 15 min | — |
| `admin_new_ip` | info | Admin signs in from a new IP in 30 days | — |
| `wipe_confirmation_failed` | critical | Wipe / passcode request cancelled after 5 wrong confirmations | — |

- One open alert per condition (`dedupe_key`); repeats increase `occurrences`. When the condition clears, the alert resolves itself.
- Auto-actions go through the normal events queue and run **once** per alert. Critical alerts are emailed to owners/admins.
- **Privacy:** tracking is off until the owner confirms employees were informed; personal/work-profile phones are never tracked; only owners/admins can view locations; every view is logged; retention purge runs every 6 h.

## Profiles assigned in the Zoho console

The MDM API lets you assign and unassign profiles to a group but documents no way to *read* which profiles a group has. Sync handles this in two ways:

1. **Direct:** `GET /groups/{id}/profiles`. If Zoho answers, that list is the source of truth and replaces the group's links (shown as **from Zoho**).
2. **Detected:** if Zoho rejects that call, sync reads `GET /devices/{id}/profiles` for each group's devices. A profile that every device in the group has is linked (shown as **detected**). Re-tried once a day.

`profile_groups.source` records where each link came from (`platform`, `zoho`, `inferred`). Links assigned from this console are never removed by detection.

## Interface

Black Swan brand: Soft Ivory pages, a Charcoal sidebar, white cards with Muted Stone dividers, Burnt Copper only for active states and progress. Headings use Parkinsans, everything else 42dot Sans, both self-hosted in `frontend/fonts/` (SIL OFL) so the strict `'self'` CSP still holds.

- **Navigation** is grouped: Monitor (Overview, Alerts, Locations), Manage (Devices, Groups, Profiles, Announcements, **Loans**), Records (Activity, Settings). The top bar has device search, the Zoho connection status, and *Sync now*.
- **Overview** opens with a setup checklist until every step is done.
- **Loans** page lists all Fineract loans with live DPD, tier, device, borrower, and *Create loan* → *Link and disburse* flows.
- **Devices and groups have their own pages** (`#/devices/<id>`, `#/groups/<id>`) so they can be linked and bookmarked.
- **Activity** has an All / Backlog tab. **Settings** is split into Zoho connection, Automation, Monitoring, Team, and Sync history tabs.
- **Phones (≤900 px):** bottom tab bar, sidebar as drawer, tables become stacked cards, dialogs become bottom sheets. No horizontal scrolling at 390 px.

## Notes and limits

- Restriction values follow the guide's field tables: most fields use `1 = allow, 0 = restrict`; camera, video and audio use `1 = allow, 2 = restrict`. Extend `ANDROID_RESTRICTIONS` in `zoho/payloads.ts` for more.
- Kiosk uses the fields that are fully legible in the guide; other kiosk fields can be passed via `extra`.
- The guide doesn't document command status codes; outcomes are read from `status_description` ("Command Success", failures) in command history.
- Profile ↔ group links are recorded when made through this app; links created directly in the Zoho console are not imported by sync (Zoho's list endpoints don't return them).
- iOS: the same model works once APNs / Apple Business Manager are set up in Zoho; use the *custom* profile purpose with iOS payload names (`restrictionspolicy`, `passcodepolicy`). iOS kiosk (single-app mode) is not yet implemented — `OVERDUE_2D` on iPhone is restrictions + optional early lock.
- **Hard scope rule for lending:** automation only ever acts on a device that is *financed and enrolled under a loan*. It is structurally impossible for it to touch a personal/BYOD phone (see `services/bridge/guards.ts`).
- **Malipopay** is read-only / inbound-only in this repo today. Outbound collection initiation is held pending Harvey's sign-off; reconciliation lifts Malipopay references from the Fineract loan `note` / `externalId`.
- **Sim callbacks** (`services/sim_callbacks.ts`) are a dev/demo tool. The webhook ingress at `/api/fineract/hooks` is production-ready; in prod the sim is replaced by Fineract's own timer-driven events.
