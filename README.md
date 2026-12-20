# White-Label Custom Domains Demo (Caddy on GCE + Cloud Run + Cloud Build)

A self-contained, live-tested demo that serves multiple customers on their own custom domains (`app.*` and `api.*`) from **one** Cloud Run deployment (`express-backend` + `nextjs-frontend`) in `asia-south1` (Mumbai), with **On-Demand TLS via Caddy**, **local disk image uploads (no GCS)**, and **separate Cloud Build CI/CD triggers**.

> **Cloud Safety:** Always use a separate demo GCP project and verify `gcloud config get project` before running any mutating `gcloud` command.

---

## 1. End-to-End Architecture & Request Flow

```text
Customer Browser (e.g. Shop A: app.caddy-a.<ORIGIN> & api.caddy-a.<ORIGIN>)
        │
        │  Both CNAME ──▶ t-xxxxxxxx.caddy.<ORIGIN>
        │  Wildcard A (*.caddy) ──▶ Caddy VM static IP
        ▼
┌─────────────────────────────────────────────────────────────┐
│  wl-caddy VM (e2-small, Debian 12, asia-south1)             │
│  • On-Demand TLS (Let's Encrypt) + local cert cache on disk │
│  • Local ask proxy (127.0.0.1:5555/check)                   │
│  • Overwrites: X-Customer-Host, X-Customer-IP,              │
│                X-Proxy-Secret                               │
│  • Host split: ^api\. -> api.<ORIGIN>, else -> app.<ORIGIN> │
└─────────────────────────────────────────────────────────────┘
        │
        ▼
Global External ALB (cloud-run-demo-lb, app-ssl-cert ACTIVE)
  + Cloud Armor (cloud-run-demo-armor-policy, Rule 90 host filter)
        │  Accepts ONLY Host == app.<ORIGIN> or api.<ORIGIN> (else 403)
        ▼
┌──────────────────────────────┐     ┌──────────────────────────────┐
│  nextjs-frontend (Cloud Run) │     │  express-backend (Cloud Run) │
│  • sa-frontend               │     │  • sa-backend (--max=1)      │
│  • middleware.js:            │────▶│  • /api/tenant (ask + SSR)   │
│    - secret check (403)      │     │  • /api/uploads (local disk) │
│    - 30s tenant cache        │     │  • /api/items (per-tenant)   │
│    - unknown/suspend (404)   │     │  • CORS: peer app.* ONLY     │
│    - API down (503)          │     │  • MongoDB (DB_NAME=wl_demo) │
└──────────────────────────────┘     └──────────────────────────────┘
```

### Flow A: First Visit (On-Demand TLS Issuance)
1. Browser requests `https://app.caddy-a.<ORIGIN>`. Caddy has no certificate for it yet.
2. Caddy calls its internal `ask` endpoint (`http://127.0.0.1:5555/check?domain=...`), which proxies to `https://api.<ORIGIN>/api/tenant?domain=...` with `X-Proxy-Secret`.
3. `express-backend` checks MongoDB (`wl_demo.domains` for `status: 'active'`):
   - **Missing / suspended / API down (`404` / error):** TLS handshake fails immediately; no cert is requested.
   - **Active (`200`):** Caddy obtains a Let's Encrypt certificate (HTTP-01 / TLS-ALPN-01) and caches it in memory and on local disk.
4. The page loads and calls `https://api.caddy-a.<ORIGIN>`. Caddy repeats steps 2–3 for the API domain, so the **first visitor waits twice**. Later visits use the cached certificate without calling `ask`.

### Flow B: Role of `wl-proxy-secret`
`wl-proxy-secret` (32-byte random hex in Secret Manager) proves a request carrying `X-Customer-Host` came from a trusted component — not a direct attacker spoofing headers against `app.<ORIGIN>` / `api.<ORIGIN>`.
- **Direct spoofed header** (no/bad secret) → **`403 Forbidden`**
- **Through Caddy** → Caddy *overwrites* `X-Customer-Host`, `X-Customer-IP`, and `X-Proxy-Secret`
- **Least privilege:**
  - `wl-caddy` VM reads `wl-proxy-secret` **only** (cannot read `Private-Mongo-URI`)
  - `nextjs-frontend` (`sa-frontend`) reads `wl-proxy-secret` **only** (cannot read `Private-Mongo-URI`)
  - `express-backend` (`sa-backend`) reads both `wl-proxy-secret` and `Private-Mongo-URI`
- **Zero-downtime rotation:** Both services accept comma-separated `old,new`; `caddy/setup.sh` and `nextjs-frontend` always send the last value (`new`).

### Flow C: Local Disk Image Uploads (No GCS)
- `POST /api/uploads` accepts raw binary `image/jpeg|png|webp|gif` (max **5 MB**), verifies **magic bytes**, and saves to `<UPLOAD_DIR>/<tenantSlug>/<uuid>.<ext>` (default `/app/uploads`).
- `GET /api/uploads/:imageKey` serves files strictly from the resolved tenant's directory with `X-Content-Type-Options: nosniff` and UUID/path-traversal checks — Shop B gets `404` for Shop A's image keys.
- `PUT /api/items/:id` and `DELETE /api/items/:id` delete replaced/removed files from disk.
- MongoDB stores only `imageKey` (responses hydrate `imageUrl`).
- **Cloud Run caveat:** Local disk is ephemeral and per-instance, so `api/cloudbuild.yaml` sets `--max-instances=1` for this demo. Files reset on new revisions or scale-to-zero; use GCS or persistent storage for production.

---

## 2. Repository Structure

```text
.
├── step.md                     # Generic from-scratch guide (local Docker + GCP)
├── CloudBuild-Plan.md          # Reusing existing Cloud Run, ALB, cert & VPC runbook
├── docker-compose.local.yml    # Local MongoDB + Redis + wl-api + wl-web (no Caddy TLS)
├── api/                        # express-backend (Express + Mongoose, port 8080)
│   ├── cloudbuild.yaml         # Builds ./api -> pushes wl-api:$COMMIT_SHA -> deploys express-backend
│   ├── .env.example            # Placeholder env template
│   ├── src/models.js           # Tenant, Domain (partial unique active host index), Item
│   ├── src/index.js            # /healthz, /api/tenant, /api/debug, /api/uploads, /api/items
│   ├── domain.js               # CLI: list | tenant | add | verify | suspend | remove
│   └── Dockerfile
├── web/                        # nextjs-frontend (Next.js 15 standalone SSR, port 3000)
│   ├── cloudbuild.yaml         # Builds ./web -> pushes wl-web:$COMMIT_SHA -> deploys nextjs-frontend
│   ├── .env.example            # Placeholder env template
│   ├── src/middleware.js       # Secret check (403), 30s tenant cache, unknown/suspend (404), API down (503)
│   ├── src/lib/tenant.js       # Runtime env helpers + secret rotation ("old,new")
│   ├── src/app/page.js         # force-dynamic SSR reading verified tenant headers
│   ├── src/app/api/healthz/route.js
│   ├── src/components/TenantItems.js
│   └── Dockerfile
└── caddy/
    ├── Caddyfile               # On-demand TLS + 127.0.0.1:5555 ask proxy + ^api\. routing
    ├── setup.sh                # Single-VM installer (staging | production, defaults app./api.)
    ├── startup.sh              # Optional multi-VM MIG startup script (pulls caddy-redis + Caddyfile from GCS)
    └── redis-startup.sh        # Optional Redis VM startup script (auth, AOF, 400mb, noeviction)
```

---

## 3. `api/domain.js` CLI Reference

Requires `MONGODB_URI` and `TARGET_DOMAIN="caddy.<ORIGIN_DOMAIN>"` (defaults to `caddy.localhost`). `DB_NAME` defaults to `wl_demo`.

| Command | Purpose |
| :--- | :--- |
| `node domain.js list` | Lists all domain records and creates MongoDB indexes |
| `node domain.js tenant <slug> "<name>" "<#hex>"` | Creates or updates a tenant (preserves existing random `t-xxxxxxxx` code) |
| `node domain.js add <slug> <appHost> <apiHost>` | Adds paired `pending` domains (`apiHost` must start with `api.`, `appHost` must not); prints CNAME & TXT records |
| `node domain.js verify <slug> <appHost> [--skip-dns]` | Verifies CNAME or TXT for **both** domains and activates them together (`--skip-dns` is local-only) |
| `node domain.js suspend <slug> <appHost>` | Marks both domains `suspended` (API returns `404` immediately; SSR within 30s) |
| `node domain.js remove <slug> <appHost>` | Deletes both domain records |

---

## 4. Deployment Guides

Full copy-paste commands are in:
- **[step.md](./step.md)** — Generic from-scratch guide for anyone running **locally** (Docker Compose) or on a **new GCP project**.
- **[CloudBuild-Plan.md](./CloudBuild-Plan.md)** — Runbook for **reusing** an existing Cloud Run, Load Balancer, SSL cert, Artifact Registry, and VPC setup.

> **Production reminder:** Remove `/api/debug` before using this architecture in real production, and consider `--no-default-url` on Cloud Run to disable raw `*.run.app` hostnames completely.

---

## 5. Multi-VM Production Notes (`caddy/startup.sh` & `caddy/redis-startup.sh`)

The single-VM demo keeps certificates on the VM's local disk. The two extra scripts in `caddy/` support a multi-VM production setup:
- **High availability:** Run 2+ `e2-small` Caddy VMs in a regional Managed Instance Group behind a **passthrough TCP Network Load Balancer** (preserves visitor IP and lets Caddy terminate customer TLS; disable HTTP/3 with `protocols h1 h2`).
- **Shared cert storage:** Build Caddy with `github.com/pberkel/caddy-storage-redis@v1.9.0` (`xcaddy`) backed by a private, password-protected Redis VM (`appendonly yes`, `maxmemory 400mb`, `noeviction`) with Caddy's 32-char `encryption_key`.
- **Redis persistence:** Prefer a **separate 10 GB persistent data disk** (survives VM replacement) with **hourly snapshots kept 2–3 days** rather than boot-disk daily snapshots, or move to Memorystore Standard if Redis downtime becomes unacceptable.
- **Health checks:** Check TCP `:443` only (not `wl-api`), so an API outage doesn't replace healthy Caddy VMs.

---

## 6. Verified Live Behavior & Key Gotchas

- **Cloud Run + CI/CD:** `express-backend` and `nextjs-frontend` deployed via separate path-filtered triggers (`deploy-wl-api` on `api/**`, `deploy-wl-web` on `web/**`), passing `/healthz`, `/api/debug` (`"storage":"local"`), and `/api/healthz`.
- **On-Demand TLS (Let's Encrypt):** Staging certs issued cleanly for `app.caddy-a` and `api.caddy-a`; live-domain cutover for `app.caddy-b` issued a production cert and served `200 in 6.66s` on the first cold request.
- **Load Balancer log IP check:**
  - Direct visit to `app.<ORIGIN>` logged **`<VISITOR_IP>`** (real visitor IP).
  - Customer domain & `ask` requests logged **`<CADDY_VM_IP>`**, *not* the visitor's IP.
  - `nextjs-frontend` SSR fetches to `api.<ORIGIN>` logged **`<CLOUD_RUN_EGRESS_IP>`**.
- **Key gotchas:**
  1. **Manual `gcloud builds submit` needs `--service-account` & `--region`:** Without `--service-account`, Cloud Build uses the default Compute SA and fails with `PERMISSION_DENIED: run.services.get`.
  2. **Match `$ZONE` to the actual `wl-caddy` VM zone** on `gcloud compute ssh` / `scp`.
  3. **No Cloud NAT present:** Keep `--vpc-egress=private-ranges-only` on `express-backend` (never switch to `all-traffic` without Cloud Router + Cloud NAT).
  4. **Cloud Armor IP rate limits (e.g. Rule `300`)** see Caddy's single IP for all customers (and Cloud Run's egress IP for SSR).
  5. **Export `TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"`** before running `api/domain.js` (otherwise it defaults to `caddy.localhost`).
  6. **Never restart Caddy while `express-backend` is down** — even with valid certs on disk/Redis, cold Caddy VMs still call `ask`.
- **Log inspection:**
  ```bash
  gcloud run services logs read express-backend --region=asia-south1 --limit=50
  gcloud run services logs read nextjs-frontend --region=asia-south1 --limit=50
  gcloud compute ssh wl-caddy --zone=<ZONE> --tunnel-through-iap \
    --command="sudo journalctl -u caddy -n 50 --no-pager"
  ```

---

## 7. Local Quick Start

`docker-compose.local.yml` runs `mongo:7`, `redis:7-alpine`, `wl-api`, and `wl-web` over plain HTTP (no Caddy TLS issuance locally). See **[step.md](./step.md#option-a--try-it-locally-no-gcp-no-domain-needed)** for the full walkthrough including local image upload testing.

```bash
docker compose -f docker-compose.local.yml up --build -d
# ... test ...
docker compose -f docker-compose.local.yml down -v
```

---

## 8. Remaining Checklist (Next Steps)

Everything in the single-VM demo works end-to-end via CLI (`api/domain.js`). The items below track what remains to move this to a full self-service, multi-VM production setup:

- [ ] **Add Redis**
  - [ ] Shared Caddy certificate storage & distributed locking (`caddy/startup.sh` + `caddy/redis-startup.sh`, custom `xcaddy` build with `caddy-storage-redis@v1.9.0`, `encryption_key`, private firewall, separate 10 GB persistent disk + hourly snapshots — or Memorystore Standard).
  - [ ] Optional Redis domain-lookup cache in front of MongoDB for `/api/tenant` so `ask` and SSR lookups stay fast and resilient during brief DB hiccups.
- [ ] **Move `api/domain.js` CLI verification & management into a UI** *(customers still add their own DNS CNAME / TXT records)*
  - [ ] Replace `node domain.js tenant` with a UI form to create/edit tenants (name, brand `#hex` color, auto-generated `t-xxxxxxxx` code).
  - [ ] Replace `node domain.js add` with a UI flow that validates the `api.` prefix rule and displays the two **CNAME** records (and alternative **TXT** records for live-domain migration) with copy buttons.
  - [ ] Replace `node domain.js verify` with a **"Verify DNS" button** that checks CNAME/TXT ownership for **both** domains and activates them together, showing clear pass/fail feedback.
  - [ ] Replace `node domain.js list` with a dashboard showing domain status (`pending` / `active` / `suspended`), peer pairing, DNS status, and TLS cert readiness.
  - [ ] Replace `node domain.js suspend` / `remove` with UI actions (with confirmation).
  - [ ] Expose authenticated backend endpoints backing the UI (so no direct MongoDB access or CLI is needed).
- [ ] **Production hardening**
  - [ ] Add user authentication & tenant RBAC (for both the domain-management UI and CRUD API).
  - [ ] Remove `/api/debug`.
  - [ ] Replace local disk image uploads (`/app/uploads`, `--max-instances=1`) with GCS signed URLs or persistent storage.
  - [ ] Scale Caddy to 2+ VMs in a regional MIG behind a passthrough TCP Network Load Balancer (`protocols h1 h2`) with Cloud Monitoring uptime checks & alerts (cert expiry `< 14 days`, `< 2` healthy VMs, `wl-ask` failures).
  - [ ] Move per-visitor rate limiting off Caddy's shared IP (read `X-Customer-IP` or enforce on Caddy).
  - [ ] Optionally add `--no-default-url` on Cloud Run services to disable raw `*.run.app` hostnames.

---

## 9. Clean Up

1. Delete the `*.caddy`, `caddy-a`, and `caddy-b` DNS records **first**.
2. Delete `wl-caddy`, `wl-caddy-ip`, `wl-allow-web`, `wl-allow-iap-ssh`, and the `wl-caddy` service account (exact commands in [step.md](./step.md#clean-up) or [CloudBuild-Plan.md](./CloudBuild-Plan.md#cleanup)).
3. Optionally delete `wl-proxy-secret`, disable `deploy-wl-api` / `deploy-wl-web`, and re-enable original triggers if restoring a prior demo.
