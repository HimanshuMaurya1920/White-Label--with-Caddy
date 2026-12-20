# Step-by-Step Guide: Run & Try White-Label Custom Domains with Caddy

This guide walks anyone cloning this repo from **zero to working** — either **locally in Docker** (5 minutes, no cloud account) or **full GCP deployment** (Cloud Run + Cloud Build CI/CD + Load Balancer + Cloud Armor + Caddy VM + real Let's Encrypt certificates).

> **Note:** If you are reusing an existing Cloud Run / Load Balancer setup in a GCP project, see [CloudBuild-Plan.md](./CloudBuild-Plan.md).

---

## Option A — Try It Locally (No GCP, No Domain Needed)

### Prerequisites
- Docker + Docker Compose
- Node.js 20.9+
- `curl`

### Step 1: Clone & start the local stack
```bash
git clone https://github.com/<OWNER>/<REPO>.git
cd <REPO>
docker compose -f docker-compose.local.yml up --build -d
```

This starts:
- `mongo:7` (`127.0.0.1:27017`)
- `redis:7-alpine` (`127.0.0.1:6379`, password: `local-redis-pass`)
- `wl-api` (`http://127.0.0.1:18080`, local image uploads in Docker volume `/app/uploads`)
- `wl-web` (`http://127.0.0.1:13000`)

*(Note: `docker-compose.local.yml` does not run Caddy TLS issuance — it tests routing, secrets, CORS, SSR, and local disk uploads over plain HTTP.)*

### Step 2: Seed two customers (`Shop A` and `Shop B`)
```bash
cd api
npm ci

export MONGODB_URI="mongodb://127.0.0.1:27017/wl_demo"
export TARGET_DOMAIN="caddy.localhost"

node domain.js tenant tenant-a "Shop A" "#b91c1c"
node domain.js tenant tenant-b "Shop B" "#047857"

node domain.js add tenant-a app.caddy-a.localhost api.caddy-a.localhost
node domain.js add tenant-b app.caddy-b.localhost api.caddy-b.localhost

# --skip-dns is for local offline testing only
node domain.js verify tenant-a app.caddy-a.localhost --skip-dns
node domain.js verify tenant-b app.caddy-b.localhost --skip-dns
node domain.js list
```

### Step 3: Verify routing, security, CORS & local disk image uploads
```bash
API="http://127.0.0.1:18080"
WEB="http://127.0.0.1:13000"
SECRET="local-dev-proxy-secret"

# Health checks (expect 200, 200)
curl -s "$API/healthz"; echo
curl -s "$WEB/api/healthz"; echo

# Own API vs Shop A proxied API
curl -s "$API/api/debug" -H "Host: wl-api.localhost"; echo
curl -s "$API/api/debug" -H "Host: wl-api.localhost" \
  -H "X-Customer-Host: api.caddy-a.localhost" \
  -H "X-Proxy-Secret: $SECRET" \
  -H "X-Customer-IP: 203.0.113.10"; echo

# Spoofed header without secret -> 403
curl -s -o /dev/null -w "%{http_code}\n" "$API/api/items" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost"

# Wrong domain role -> 404
curl -s -w "\n%{http_code}\n" "$API/api/items" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: app.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET"
curl -s -o /dev/null -w "%{http_code}\n" "$WEB/api/items" \
  -H "Host: wl-app.localhost" -H "X-Customer-Host: app.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET"

# CORS isolation (Shop B origin gets NO Access-Control-Allow-Origin header)
curl -s -D - -o /dev/null "$API/api/items" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" \
  -H "X-Proxy-Secret: $SECRET" -H "Origin: http://app.caddy-b.localhost" | grep -i access-control || echo "Blocked (expected)"

# Shop A SSR page -> 200 with "Shop A"
curl -s "$WEB/" -H "Host: wl-app.localhost" \
  -H "X-Customer-Host: app.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET" | grep -o "Shop A" | head -1

# Local disk image upload -> tenant isolation -> delete cleanup
TMP_PNG="$(mktemp)"
printf "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\x0bIDATx\x9cc\x60\x00\x02\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB\x60\x82" > "$TMP_PNG"
IMG_KEY=$(curl -s -X POST "$API/api/uploads" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" \
  -H "X-Proxy-Secret: $SECRET" -H "Content-Type: image/png" --data-binary "@$TMP_PNG" \
  | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).imageKey)")
rm -f "$TMP_PNG"

# Shop A reads it (200), Shop B gets 404
curl -s -o /dev/null -w "Shop A GET: %{http_code}\n" "$API/api/uploads/$IMG_KEY" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET"
curl -s -o /dev/null -w "Shop B GET: %{http_code}\n" "$API/api/uploads/$IMG_KEY" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-b.localhost" -H "X-Proxy-Secret: $SECRET"

# Create item -> delete item (204) -> file removed from disk (404)
ITEM_ID=$(curl -s -X POST "$API/api/items" -H "Content-Type: application/json" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET" \
  -d "{\"name\":\"Demo Espresso\",\"value\":\"250g\",\"imageKey\":\"$IMG_KEY\"}" \
  | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8'))._id)")
curl -s -o /dev/null -w "DELETE item: %{http_code}\n" -X DELETE "$API/api/items/$ITEM_ID" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET"
curl -s -o /dev/null -w "GET deleted image: %{http_code}\n" "$API/api/uploads/$IMG_KEY" \
  -H "Host: wl-api.localhost" -H "X-Customer-Host: api.caddy-a.localhost" -H "X-Proxy-Secret: $SECRET"
```

### Step 4: Clean up local stack
```bash
cd ..
docker compose -f docker-compose.local.yml down -v
```

---

## Option B — Full GCP Deployment (From Scratch)

### Prerequisites
- A **new, separate GCP project** with billing enabled *(do not run against a production project)*
- A **spare domain** (`ORIGIN_DOMAIN`) whose demo DNS records are **not** proxied through Cloudflare
- A **MongoDB Atlas** account (free `M0` cluster works for demos)
- Local tools: Node.js 20.9+, `gcloud`, `jq`, `dig`, `openssl`, `curl`

---

### Step 1: Set terminal variables
Keep using this same terminal for all steps:

```bash
export PROJECT_ID="your-demo-project-id"
export REGION="asia-south1"
export ZONE="asia-south1-a"
export ORIGIN_DOMAIN="your-domain.com"
export ACME_EMAIL="you@your-domain.com"
export APP_HOST="app.${ORIGIN_DOMAIN}"
export API_HOST="api.${ORIGIN_DOMAIN}"
export TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"
export REPO="app-images"
export SA="${PROJECT_ID}.iam.gserviceaccount.com"
export CB_SA="sa-cloudbuild@${SA}"

gcloud config set project "$PROJECT_ID"
gcloud config get project   # verify this is your DEMO project
export PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
```

### Step 2: Set up MongoDB Atlas
1. Create a free `M0` cluster in Atlas.
2. Create a database user with a long alphanumeric password (avoids URL encoding issues).
3. Under **Network Access**, allow `0.0.0.0/0` (**demo only, no real data** — Cloud Run has no fixed IP without Cloud NAT).
4. Load the connection string silently into your terminal:
   ```bash
   read -rs MONGODB_URI && echo && export MONGODB_URI
   ```
5. Verify connection & create indexes:
   ```bash
   (cd api && npm ci && node domain.js list)
   ```

### Step 3: Enable APIs, VPC, Artifact Registry & Secrets
```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  compute.googleapis.com \
  iap.googleapis.com

# VPC & subnet shared by express-backend Direct VPC Egress and wl-caddy VM
gcloud compute networks create cloud-run-demo-vpc --subnet-mode=custom
gcloud compute networks subnets create cloud-run-subnet \
  --network=cloud-run-demo-vpc --region="$REGION" --range=10.10.0.0/24

gcloud artifacts repositories create "$REPO" \
  --repository-format=docker --location="$REGION"

# Shared secret between Caddy, web, and api
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create wl-proxy-secret --data-file=-
# MongoDB URI secret
printf %s "$MONGODB_URI" | gcloud secrets create Private-Mongo-URI --data-file=-
```

### Step 4: Create Least-Privilege Service Accounts
```bash
# Runtime SAs (0 project-wide roles)
gcloud iam service-accounts create sa-backend --display-name="WL API Runtime SA"
gcloud iam service-accounts create sa-frontend --display-name="WL Web Runtime SA"

# Per-secret bindings (sa-frontend cannot read MongoDB password)
gcloud secrets add-iam-policy-binding Private-Mongo-URI \
  --member="serviceAccount:sa-backend@${SA}" --role="roles/secretmanager.secretAccessor"
gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:sa-backend@${SA}" --role="roles/secretmanager.secretAccessor"
gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:sa-frontend@${SA}" --role="roles/secretmanager.secretAccessor"

# Dedicated Cloud Build CI/CD SA
gcloud iam service-accounts create sa-cloudbuild --display-name="Cloud Build CI/CD SA"
for role in \
  roles/cloudbuild.builds.builder \
  roles/artifactregistry.writer \
  roles/logging.logWriter \
  roles/run.admin; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${CB_SA}" --role="$role"
done

gcloud iam service-accounts add-iam-policy-binding "sa-backend@${SA}" \
  --member="serviceAccount:${CB_SA}" --role="roles/iam.serviceAccountUser"
gcloud iam service-accounts add-iam-policy-binding "sa-frontend@${SA}" \
  --member="serviceAccount:${CB_SA}" --role="roles/iam.serviceAccountUser"
gcloud iam service-accounts add-iam-policy-binding "$CB_SA" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-cloudbuild.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"
```

### Step 5: Deploy Both Cloud Run Services (One-Time Bootstrap)
> **Important:** Always pass `--service-account` and `--region` on manual `gcloud builds submit`. Without `--service-account`, Cloud Build defaults to the Compute SA and fails with `PERMISSION_DENIED: run.services.get`. If `sa-cloudbuild` hits a staging-bucket read error, check its `roles/cloudbuild.builds.builder` binding.

```bash
gcloud builds submit \
  --config=api/cloudbuild.yaml \
  --substitutions=COMMIT_SHA=initial \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}" \
  --region="$REGION" .

gcloud builds submit \
  --config=web/cloudbuild.yaml \
  --substitutions=COMMIT_SHA=initial \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}" \
  --region="$REGION" .

# Set domain env vars once (future CI/CD deploys preserve these)
gcloud run services update express-backend \
  --region="$REGION" \
  --update-env-vars="OWN_HOSTS=${API_HOST},OWN_APP_ORIGIN=https://${APP_HOST},DB_NAME=wl_demo"

gcloud run services update nextjs-frontend \
  --region="$REGION" \
  --update-env-vars="OWN_HOSTS=${APP_HOST},API_URL=https://${API_HOST}"
```

> **Local image storage note:** `api/cloudbuild.yaml` sets `--max-instances=1` because uploaded images live on Cloud Run's local disk (`/app/uploads`). Files reset on new revisions or scale-to-zero.

### Step 6: Set Up Cloud Build CI/CD Triggers
1. Link your GitHub repo under **GCP Console → Cloud Build → Repositories** (`asia-south1`).
2. Create both path-filtered triggers (2nd-gen example):
   ```bash
   gcloud builds connections list --region="$REGION"
   gcloud builds repositories list --connection=<CONNECTION_NAME> --region="$REGION"

   REPO_RES="projects/${PROJECT_ID}/locations/${REGION}/connections/<CONNECTION_NAME>/repositories/<REPO_RESOURCE>"

   gcloud builds triggers create github \
     --name="deploy-wl-api" --region="$REGION" \
     --repository="${REPO_RES}" \
     --branch-pattern="^main$" --included-files="api/**" \
     --build-config="api/cloudbuild.yaml" \
     --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}"

   gcloud builds triggers create github \
     --name="deploy-wl-web" --region="$REGION" \
     --repository="${REPO_RES}" \
     --branch-pattern="^main$" --included-files="web/**" \
     --build-config="web/cloudbuild.yaml" \
     --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}"
   ```
   *(For a **1st-gen** GitHub App connection, replace `--repository="${REPO_RES}"` with `--repo-owner="<OWNER>" --repo-name="<REPO>"`.)*
3. Smoke-test both triggers:
   ```bash
   gcloud builds triggers run deploy-wl-api --branch=main --region="$REGION"
   gcloud builds triggers run deploy-wl-web --branch=main --region="$REGION"
   ```

### Step 7: Global External Load Balancer, SSL Cert & Cloud Armor Rule 90
```bash
gcloud compute addresses create app-lb-ip --global
export LB_IP=$(gcloud compute addresses describe app-lb-ip --global --format='value(address)')
echo "LB_IP=$LB_IP"

gcloud compute network-endpoint-groups create cb-demo-frontend-neg --region="$REGION" \
  --network-endpoint-type=serverless --cloud-run-service=nextjs-frontend
gcloud compute network-endpoint-groups create cb-demo-backend-neg --region="$REGION" \
  --network-endpoint-type=serverless --cloud-run-service=express-backend

for pair in "frontend:cb-demo-frontend-neg" "backend:cb-demo-backend-neg"; do
  NAME="cb-demo-${pair%%:*}-bs"
  NEG="${pair#*:}"
  gcloud compute backend-services create "$NAME" --global \
    --load-balancing-scheme=EXTERNAL_MANAGED --enable-logging --logging-sample-rate=1
  gcloud compute backend-services add-backend "$NAME" --global \
    --network-endpoint-group="$NEG" --network-endpoint-group-region="$REGION"
done

gcloud compute url-maps create cloud-run-demo-lb --global --default-service=cb-demo-frontend-bs
gcloud compute url-maps add-path-matcher cloud-run-demo-lb --global \
  --path-matcher-name=app --new-hosts="$APP_HOST" --default-service=cb-demo-frontend-bs
gcloud compute url-maps add-path-matcher cloud-run-demo-lb --global \
  --path-matcher-name=api --new-hosts="$API_HOST" --default-service=cb-demo-backend-bs
```

Add two **`A` records** in DNS pointing to **`$LB_IP`**: `app` and `api`.

```bash
gcloud compute ssl-certificates create app-ssl-cert --global --domains="${APP_HOST},${API_HOST}"
gcloud compute target-https-proxies create cloud-run-demo-lb-target-proxy --global \
  --url-map=cloud-run-demo-lb --ssl-certificates=app-ssl-cert
gcloud compute forwarding-rules create cloud-run-demo-https --global \
  --load-balancing-scheme=EXTERNAL_MANAGED --network-tier=PREMIUM \
  --address=app-lb-ip --target-https-proxy=cloud-run-demo-lb-target-proxy --ports=443

# Cloud Armor Rule 90: allow ONLY our own hostnames
gcloud compute security-policies create cloud-run-demo-armor-policy
gcloud compute security-policies rules create 90 \
  --security-policy=cloud-run-demo-armor-policy \
  --action=deny-403 --description="Allow only app and api hostnames" \
  --expression="!(request.headers['host'].lower() == '${APP_HOST}' || request.headers['host'].lower() == '${API_HOST}')"

for bs in cb-demo-frontend-bs cb-demo-backend-bs; do
  gcloud compute backend-services update "$bs" --global --security-policy=cloud-run-demo-armor-policy
done

# Wait until ACTIVE (can take up to ~1 hour)
gcloud compute ssl-certificates describe app-ssl-cert --global --format='value(managed.status)'
```

Verify before moving on:
```bash
curl -s "https://${API_HOST}/healthz"      # {"status":"ok","db":"connected"}
curl -s "https://${API_HOST}/api/debug"    # "tenant":"own","storage":"local"
curl -s "https://${APP_HOST}/api/healthz"  # {"status":"ok"}
curl -sk -o /dev/null -w '%{http_code}\n' --resolve "unknown.example.com:443:${LB_IP}" https://unknown.example.com/   # 403
```

### Step 8: Create Caddy VM & Wildcard DNS
*(Reuses `cloud-run-demo-vpc` / `cloud-run-subnet`. Reminder: `e2-small` and its static IP are billed at standard rates in `asia-south1`, not Always Free.)*

```bash
gcloud compute firewall-rules create wl-allow-web --network=cloud-run-demo-vpc \
  --allow=tcp:80,tcp:443,udp:443 --source-ranges=0.0.0.0/0
gcloud compute firewall-rules create wl-allow-iap-ssh --network=cloud-run-demo-vpc \
  --allow=tcp:22 --source-ranges=35.235.240.0/20

gcloud compute addresses create wl-caddy-ip --region="$REGION"
export CADDY_IP=$(gcloud compute addresses describe wl-caddy-ip --region="$REGION" --format='value(address)')
echo "Add unproxied wildcard DNS A record: *.caddy -> ${CADDY_IP}"

gcloud iam service-accounts create wl-caddy --display-name="WL Caddy VM SA"
gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:wl-caddy@${SA}" --role="roles/secretmanager.secretAccessor"

gcloud compute instances create wl-caddy --zone="$ZONE" \
  --machine-type=e2-small --image-family=debian-12 --image-project=debian-cloud \
  --subnet=cloud-run-subnet --address="$CADDY_IP" --shielded-secure-boot \
  --service-account="wl-caddy@${SA}" --scopes=cloud-platform
```

Add an **unproxied** DNS `A` record: **`*.caddy`** → `<CADDY_IP>`, then verify:
```bash
dig +short "anything.caddy.${ORIGIN_DOMAIN}"   # must print CADDY_IP
```

### Step 9: Install Caddy in Staging Mode
```bash
gcloud compute scp caddy/Caddyfile caddy/setup.sh wl-caddy: --zone="$ZONE" --tunnel-through-iap
gcloud compute ssh wl-caddy --zone="$ZONE" --tunnel-through-iap \
  --command="sudo bash setup.sh ${PROJECT_ID} ${ORIGIN_DOMAIN} ${ACME_EMAIL} staging"

# Must fail (no active customer domains yet)
curl -sk "https://anything.caddy.${ORIGIN_DOMAIN}/" || echo "refused, as expected"
```

### Step 10: Add Customer Domains (`Shop A`) & Switch to Production Certs
If you opened a new terminal, make sure `ORIGIN_DOMAIN`, `TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"`, and `MONGODB_URI` are exported first (`DB_NAME` defaults to `wl_demo`).

```bash
cd api
export APP_A="app.caddy-a.${ORIGIN_DOMAIN}" API_A="api.caddy-a.${ORIGIN_DOMAIN}"
export APP_B="app.caddy-b.${ORIGIN_DOMAIN}" API_B="api.caddy-b.${ORIGIN_DOMAIN}"
issuer() { echo | openssl s_client -connect "$1:443" -servername "$1" 2>/dev/null | openssl x509 -noout -issuer -dates; }

node domain.js tenant tenant-a "Shop A" "#b91c1c"
node domain.js tenant tenant-b "Shop B" "#047857"
node domain.js add tenant-a "$APP_A" "$API_A"
```
1. Create **both** printed CNAME records in DNS (unproxied; both point to `t-xxxxxxxx.caddy.<ORIGIN_DOMAIN>`).
2. Verify ownership and turn both on together:
   ```bash
   node domain.js verify tenant-a "$APP_A"
   ```
3. Hit both once to trigger staging certs, then check the issuer contains `STAGING`:
   ```bash
   for i in first second; do
     for u in "$APP_A/" "$API_A/api/items"; do
       curl -sk -o /dev/null -w "$i %{http_code} in %{time_total}s $u\n" "https://$u"
     done
   done
   issuer "$APP_A"; issuer "$API_A"
   ```
4. Switch Caddy to **production** Let's Encrypt and verify HTTP `200` **without `-k`**:
   ```bash
   gcloud compute ssh wl-caddy --zone="$ZONE" --tunnel-through-iap \
     --command="sudo bash setup.sh ${PROJECT_ID} ${ORIGIN_DOMAIN} ${ACME_EMAIL} production"
   for u in "$APP_A/" "$API_A/api/items"; do curl -s -o /dev/null -w "%{http_code} $u\n" "https://$u"; done
   issuer "$APP_A"; issuer "$API_A"
   ```
5. Open `https://app.caddy-a.<ORIGIN_DOMAIN>` — red **"Shop A"** header, valid HTTPS, and add/edit/delete an item with an image.

### Step 11: Test Live-Domain Migration (`Shop B`)
1. Point `app.caddy-b.<ORIGIN_DOMAIN>` at any existing site (TTL 60s) to simulate an old site.
2. Run `node domain.js add tenant-b "$APP_B" "$API_B"`.
3. Create **only** the CNAME for `api.caddy-b` and the **TXT** record for `app.caddy-b`.
4. Verify before cutover:
   ```bash
   node domain.js verify tenant-b "$APP_B"
   curl -s "https://${API_B}/api/debug" | jq .tenant
   ```
5. Start a watcher in a second terminal to record errors/latency during cutover:
   ```bash
   while true; do
     echo "$(date +%T) $(curl -s -m 20 -o /dev/null -w '%{http_code} %{remote_ip} ssl=%{ssl_verify_result} %{time_total}s' https://${APP_B}/)"
     sleep 2
   done
   ```
6. Replace `app.caddy-b`'s record with its CNAME. Do **not** hit Caddy until the authoritative NS serves the CNAME (Let's Encrypt allows only 5 failed checks/domain/hour):
   ```bash
   NS=$(dig +short NS "$ORIGIN_DOMAIN" | head -1)
   dig +short CNAME "$APP_B" "@$NS"
   curl -s -o /dev/null -w '%{http_code} in %{time_total}s\n' \
     --resolve "${APP_B}:443:${CADDY_IP}" "https://${APP_B}/"
   ```

### Step 12: Verify Security & Failure Behavior
```bash
# 1. Right Host & tenant headers
curl -s "https://${API_A}/api/debug" | jq

# 2. Header spoofing (expect "tenant-a", 403, 403)
curl -s -H "X-Customer-Host: ${API_B}" "https://${API_A}/api/debug" | jq .tenant
curl -s -o /dev/null -w '%{http_code}\n' -H "X-Customer-Host: ${API_A}" "https://${API_HOST}/api/items"
curl -s -o /dev/null -w '%{http_code}\n' -H "X-Customer-Host: ${APP_A}" "https://${APP_HOST}/"

# 3. CORS isolation (expect header for APP_A only)
for o in "$APP_A" "$APP_B"; do
  echo "== $o"
  curl -s -o /dev/null -D - -H "Origin: https://${o}" "https://${API_A}/api/items" | grep -i access-control-allow-origin || true
done

# 4. Wrong domain role (expect 404, 404)
curl -s -o /dev/null -w '%{http_code}\n' "https://${APP_A}/api/items"
curl -s -o /dev/null -w '%{http_code}\n' "https://${API_A}/"

# 5. Claiming another tenant's domain (expect "ownership check failed")
node domain.js add tenant-b "$APP_A" "$API_A"
node domain.js verify tenant-b "$APP_A"
node domain.js remove tenant-b "$APP_A"

# 6. Unknown domain refused
curl -s "https://not-added.caddy.${ORIGIN_DOMAIN}/" || echo "refused, as expected"

# 7. Certs survive VM reboot (compare dates)
issuer "$APP_A"
gcloud compute instances reset wl-caddy --zone="$ZONE"
until curl -s -m 5 -o /dev/null "https://${APP_A}/"; do sleep 2; done
issuer "$APP_A"

# 8. VM stopped: customer domain down (000), own app still up (200)
gcloud compute instances stop wl-caddy --zone="$ZONE"
curl -s -m 10 -o /dev/null -w 'customer=%{http_code}\n' "https://${APP_A}/"
curl -s -o /dev/null -w 'own=%{http_code}\n' "https://${APP_HOST}/"
gcloud compute instances start wl-caddy --zone="$ZONE"

# 9. Suspend & re-verify (API -> 404 immediately; web within 30s)
node domain.js suspend tenant-a "$APP_A"
curl -s -o /dev/null -w '%{http_code}\n' "https://${API_A}/api/items"
node domain.js verify tenant-a "$APP_A"

# 10. Confirm Cloud Armor sees Caddy's IP for customer traffic
gcloud logging read 'resource.type="http_load_balancer"' --freshness=10m --limit=5 \
  --format='table(httpRequest.remoteIp,httpRequest.requestUrl,httpRequest.status)'
```

---

### Common Gotchas & Logs

| Symptom | Fix |
| :--- | :--- |
| `PERMISSION_DENIED: run.services.get` on `gcloud builds submit` | Pass `--service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}"` and `--region="$REGION"`. |
| `domain.js` prints `caddy.localhost` | Export `ORIGIN_DOMAIN` and `TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"` first. |
| `gcloud compute ssh` says instance not found | Check actual zone: `gcloud compute instances list --filter="name=wl-caddy" --format="value(zone)"`. |
| `403` on customer domain with `bad proxy secret` | Re-run `setup.sh` and redeploy both Cloud Run services so secrets match. |
| `429` during API testing | Cloud Armor per-IP rate limits see Caddy's single IP for all customers. |
| All customer domains fail after Caddy restart | Never restart Caddy while `express-backend` is down — cold VMs still call `ask` even with saved certs. |
| Check Caddy & Cloud Run logs | `gcloud compute ssh wl-caddy --zone="$ZONE" --tunnel-through-iap --command="sudo journalctl -u caddy -n 50 --no-pager"` and `gcloud run services logs read express-backend --region="$REGION" --limit=50` |

> **Hardening before real production:** Remove `/api/debug`, optionally add `--no-default-url` on both Cloud Run services to disable default `*.run.app` hostnames, and use GCS or persistent storage instead of Cloud Run local disk for uploads.

---

### Clean Up
1. Delete all DNS records created for the demo **first** (`*.caddy`, `caddy-a`, `caddy-b`, `app`, `api`).
2. Delete the MongoDB Atlas cluster.
3. If you created a dedicated demo GCP project, delete it:
   ```bash
   echo "$PROJECT_ID"
   gcloud projects delete "$PROJECT_ID"
   ```
   Or delete just the Caddy VM resources:
   ```bash
   gcloud compute instances delete wl-caddy --zone="$ZONE"
   gcloud compute addresses delete wl-caddy-ip --region="$REGION"
   gcloud compute firewall-rules delete wl-allow-web wl-allow-iap-ssh
   gcloud iam service-accounts delete "wl-caddy@${SA}"
   ```
