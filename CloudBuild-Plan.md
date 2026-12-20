# White-Label Caddy Demo — Reused Infrastructure Runbook (Part 1 + Part 2)

Deploys this demo directly into an existing Cloud Run setup (`express-backend` and `nextjs-frontend`) in `asia-south1` with **separate Cloud Build triggers** (`deploy-wl-api` and `deploy-wl-web`), reusing existing NEGs, backend services, Load Balancer, ACTIVE SSL cert, service accounts, Artifact Registry, `Private-Mongo-URI`, and `cloud-run-demo-vpc`.

> **Cloud Safety:** Review and execute every command yourself. Always verify `gcloud config get project` prints your **demo** project ID before running mutating commands.

---

## Reused vs. New Resources

| Resource | Action | Exact Name |
| :--- | :--- | :--- |
| Cloud Run services | **Reuse names** | `express-backend` (`--max-instances=1`, local disk uploads), `nextjs-frontend` (`--max-instances=2`) |
| NEGs & Backend Services | **Reuse** | `cb-demo-backend-neg`/`cb-demo-backend-bs`, `cb-demo-frontend-neg`/`cb-demo-frontend-bs` |
| LB, Proxy & Static IP | **Reuse** | `cloud-run-demo-lb`, `cloud-run-demo-lb-target-proxy`, `app-lb-ip` (`<LB_STATIC_IP>`) |
| SSL Cert & Domains | **Reuse (ACTIVE)** | `app-ssl-cert` (`app.<ORIGIN_DOMAIN>`, `api.<ORIGIN_DOMAIN>`) |
| Cloud Armor Policy | **Reuse + Rule 90** | `cloud-run-demo-armor-policy` |
| Artifact Registry | **Reuse** | `app-images` (`asia-south1`) |
| MongoDB Secret | **Reuse** | `Private-Mongo-URI` (`DB_NAME=wl_demo` isolates collections) |
| Service Accounts | **Reuse** | `sa-backend`, `sa-frontend`, `sa-cloudbuild` |
| VPC & Subnet | **Reuse** | `cloud-run-demo-vpc`, `cloud-run-subnet` (`10.10.0.0/24`) |
| Cloud Build Triggers | **New (separate)** | `deploy-wl-api` (`api/**`), `deploy-wl-web` (`web/**`) |
| Proxy Secret | **New** | `wl-proxy-secret` |
| Caddy VM + SA + IP | **New** | `wl-caddy` (`e2-small`, Debian 12), `wl-caddy` SA, `wl-caddy-ip`, `*.caddy` DNS |

---

## Why `wl-proxy-secret` Exists

Both `app.<ORIGIN_DOMAIN>` and `api.<ORIGIN_DOMAIN>` are publicly reachable through the Load Balancer. `wl-proxy-secret` prevents anyone from forging `X-Customer-Host` directly against those URLs:

1. **Caddy `ask` check (`127.0.0.1:5555` → `/api/tenant`):** Stops outsiders from enumerating active customer domains.
2. **Customer traffic (`Caddy` → ALB → Cloud Run):** Caddy overwrites `X-Customer-Host`, `X-Customer-IP`, and `X-Proxy-Secret`; Cloud Run rejects missing/wrong secrets with `403`.
3. **SSR calls (`nextjs-frontend` → `express-backend`):** Authenticates internal tenant and initial-items fetches.

Both services accept comma-separated `old,new` for zero-downtime rotation, while `caddy/setup.sh` and `nextjs-frontend` always send the last value (`new`).

---

## Part 1: GitHub + Cloud Run + Cloud Build CI/CD

### 1. Set terminal variables & verify project
```bash
export PROJECT_ID="your-demo-project-id"
export REGION="asia-south1"
export ZONE="asia-south1-a"   # update if wl-caddy is placed in a different zone
export ORIGIN_DOMAIN="your-domain.com"
export ACME_EMAIL="you@your-domain.com"
export APP_HOST="app.${ORIGIN_DOMAIN}"
export API_HOST="api.${ORIGIN_DOMAIN}"
export TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"
export SA="${PROJECT_ID}.iam.gserviceaccount.com"
export CB_SA="sa-cloudbuild@${SA}"
export LB_IP="<LB_STATIC_IP>"

gcloud config set project "$PROJECT_ID"
gcloud config get project
```

### 2. Push repo to GitHub
```bash
cd <REPO_DIR>
git remote add origin git@github.com:<OWNER>/<REPO>.git
git push -u origin main
```

### 3. Create `wl-proxy-secret` & grant IAM
`sa-backend` already has `roles/secretmanager.secretAccessor` on `Private-Mongo-URI`.
```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create wl-proxy-secret --data-file=-

gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:sa-backend@${SA}" --role="roles/secretmanager.secretAccessor"

gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:sa-frontend@${SA}" --role="roles/secretmanager.secretAccessor"
```

### 4. Bootstrap both Cloud Run services (one-time)
> **Important:** Always pass `--service-account` and `--region` on manual `gcloud builds submit`. Without `--service-account`, Cloud Build uses the default Compute SA and fails with `PERMISSION_DENIED: Permission 'run.services.get' denied`. (If `sa-cloudbuild` cannot read the staging bucket, pass a bucket it can access or verify `roles/cloudbuild.builds.builder`.)

```bash
gcloud builds submit \
  --config=api/cloudbuild.yaml \
  --substitutions=COMMIT_SHA=initial \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}" \
  --region="$REGION" \
  .

gcloud builds submit \
  --config=web/cloudbuild.yaml \
  --substitutions=COMMIT_SHA=initial \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}" \
  --region="$REGION" \
  .

# Set runtime env vars once (preserved across all future CI/CD deploys)
gcloud run services update express-backend \
  --region="$REGION" \
  --update-env-vars="OWN_HOSTS=${API_HOST},OWN_APP_ORIGIN=https://${APP_HOST},DB_NAME=wl_demo"

gcloud run services update nextjs-frontend \
  --region="$REGION" \
  --update-env-vars="OWN_HOSTS=${APP_HOST},API_URL=https://${API_HOST}"
```

*(Note: If no Cloud Router / Cloud NAT exists in `asia-south1`, keep `--vpc-egress=private-ranges-only` in `api/cloudbuild.yaml`. Do not switch to `all-traffic` without Cloud Router + Cloud NAT.)*

### 5. Pause old triggers & create separate Cloud Build triggers
```bash
gcloud builds triggers disable deploy-backend --region="$REGION"
gcloud builds triggers disable frontend-ciicd --region="$REGION"
```

Link your new GitHub repo in **GCP Console → Cloud Build → Repositories** (`asia-south1`), then create both triggers via Console UI or CLI:

**2nd-gen GitHub connection:**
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

### 6. Verify Part 1
```bash
gcloud builds triggers run deploy-wl-api --branch=main --region="$REGION"
gcloud builds triggers run deploy-wl-web --branch=main --region="$REGION"

curl -s "https://${API_HOST}/healthz"      # {"status":"ok","db":"connected"}
curl -s "https://${API_HOST}/api/debug"    # "tenant":"own","storage":"local"
curl -s "https://${APP_HOST}/api/healthz"  # {"status":"ok"}
```

---

## Part 2: Cloud Armor Rule 90 + Caddy VM + Customer Domains + Tests

### 7. Add Cloud Armor Rule `90` (block unknown Host headers)
```bash
gcloud compute security-policies rules create 90 \
  --security-policy=cloud-run-demo-armor-policy \
  --action=deny-403 \
  --description="Allow only app and api hostnames" \
  --expression="!(request.headers['host'].lower() == '${APP_HOST}' || request.headers['host'].lower() == '${API_HOST}')"

curl -sk -o /dev/null -w '%{http_code}\n' \
  --resolve "unknown.example.com:443:${LB_IP}" https://unknown.example.com/   # expect 403
```

*(Note: If Cloud Armor has a per-IP throttle rule such as Rule `300` at 20 req/min on `/api/items`, remember Cloud Armor sees Caddy's single IP for all customers.)*

### 8. Create Caddy VM (reusing `cloud-run-demo-vpc` / `cloud-run-subnet`)
```bash
gcloud services enable iap.googleapis.com

gcloud compute firewall-rules create wl-allow-web \
  --network=cloud-run-demo-vpc --allow=tcp:80,tcp:443,udp:443 --source-ranges=0.0.0.0/0
gcloud compute firewall-rules create wl-allow-iap-ssh \
  --network=cloud-run-demo-vpc --allow=tcp:22 --source-ranges=35.235.240.0/20

gcloud compute addresses create wl-caddy-ip --region="$REGION"
export CADDY_IP=$(gcloud compute addresses describe wl-caddy-ip --region="$REGION" --format='value(address)')
echo "Add unproxied DNS A record: *.caddy -> ${CADDY_IP}"

gcloud iam service-accounts create wl-caddy --display-name="WL Caddy VM SA"
gcloud secrets add-iam-policy-binding wl-proxy-secret \
  --member="serviceAccount:wl-caddy@${SA}" --role="roles/secretmanager.secretAccessor"

gcloud compute instances create wl-caddy --zone="$ZONE" \
  --machine-type=e2-small --image-family=debian-12 --image-project=debian-cloud \
  --subnet=cloud-run-subnet --address="$CADDY_IP" --shielded-secure-boot \
  --service-account="wl-caddy@${SA}" --scopes=cloud-platform
```

Add unproxied DNS **`A`** record: **`*.caddy`** → `<CADDY_IP>`. Confirm with `dig +short anything.caddy.$ORIGIN_DOMAIN`.

### 9. Install Caddy in staging mode
Verify `$ZONE` matches the actual `wl-caddy` VM zone first:
```bash
gcloud compute instances list --filter="name=wl-caddy" --format="value(zone)"

gcloud compute scp caddy/Caddyfile caddy/setup.sh wl-caddy: --zone="$ZONE" --tunnel-through-iap
gcloud compute ssh wl-caddy --zone="$ZONE" --tunnel-through-iap \
  --command="sudo bash setup.sh ${PROJECT_ID} ${ORIGIN_DOMAIN} ${ACME_EMAIL} staging"

# Must refuse (no active domains yet)
curl -sk "https://anything.caddy.${ORIGIN_DOMAIN}/" || echo "refused, as expected"
```

### 10. Seed `Shop A` & `Shop B`, test staging, then switch to production
Make sure `ORIGIN_DOMAIN` and `TARGET_DOMAIN="caddy.${ORIGIN_DOMAIN}"` are exported (otherwise `domain.js` defaults `TARGET_DOMAIN` to `caddy.localhost`). `DB_NAME` defaults to `wl_demo`.

```bash
cd api
npm ci
read -rs MONGODB_URI && echo && export MONGODB_URI

node domain.js tenant tenant-a "Shop A" "#b91c1c"
node domain.js tenant tenant-b "Shop B" "#047857"

export APP_A="app.caddy-a.${ORIGIN_DOMAIN}" API_A="api.caddy-a.${ORIGIN_DOMAIN}"
export APP_B="app.caddy-b.${ORIGIN_DOMAIN}" API_B="api.caddy-b.${ORIGIN_DOMAIN}"
issuer() { echo | openssl s_client -connect "$1:443" -servername "$1" 2>/dev/null | openssl x509 -noout -issuer -dates; }

# Shop A: add, create BOTH printed CNAMEs in DNS, verify together
node domain.js add tenant-a "$APP_A" "$API_A"
node domain.js verify tenant-a "$APP_A"

for i in first second; do
  for u in "$APP_A/" "$API_A/api/items"; do
    curl -sk -o /dev/null -w "$i %{http_code} in %{time_total}s $u\n" "https://$u"
  done
done
issuer "$APP_A"; issuer "$API_A"   # staging cert

# Switch Caddy to production Let's Encrypt & verify without -k
gcloud compute ssh wl-caddy --zone="$ZONE" --tunnel-through-iap \
  --command="sudo bash setup.sh ${PROJECT_ID} ${ORIGIN_DOMAIN} ${ACME_EMAIL} production"
for u in "$APP_A/" "$API_A/api/items"; do curl -s -o /dev/null -w "%{http_code} $u\n" "https://$u"; done
issuer "$APP_A"; issuer "$API_A"
```

### 11. Shop B live-domain migration
1. Point `app.caddy-b.<ORIGIN_DOMAIN>` at an existing site (TTL 60s).
2. Run `node domain.js add tenant-b "$APP_B" "$API_B"`.
3. Create **only** the CNAME for `api.caddy-b` and the **TXT** record for `app.caddy-b`.
4. Verify before cutover: `node domain.js verify tenant-b "$APP_B"` and warm `https://${API_B}/api/debug`.
5. Start a watcher loop in a second terminal to record any errors or slow requests during cutover:
   ```bash
   while true; do
     echo "$(date +%T) $(curl -s -m 20 -o /dev/null -w '%{http_code} %{remote_ip} ssl=%{ssl_verify_result} %{time_total}s' https://${APP_B}/)"
     sleep 2
   done
   ```
6. Replace `app.caddy-b` with its CNAME. Once authoritative NS returns it, warm the cert:
   ```bash
   NS=$(dig +short NS "$ORIGIN_DOMAIN" | head -1)
   dig +short CNAME "$APP_B" "@$NS"
   curl -s -o /dev/null -w '%{http_code} in %{time_total}s\n' --resolve "${APP_B}:443:${CADDY_IP}" "https://${APP_B}/"
   ```

### 12. Security, resilience & Load Balancer IP verification
```bash
# 1. Headers & tenant resolution
curl -s "https://${API_A}/api/debug" | jq

# 2. Spoofing checks (expect "tenant-a", 403, 403)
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

# 5. Claiming another tenant's active domain (expect "ownership check failed")
node domain.js add tenant-b "$APP_A" "$API_A"
node domain.js verify tenant-b "$APP_A"
node domain.js remove tenant-b "$APP_A"

# 6. Unknown domain refused
curl -s "https://not-added.caddy.${ORIGIN_DOMAIN}/" || echo "refused, as expected"

# 7. Certs persist across VM reboot (dates must match)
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

# 10. Confirm Cloud Armor logs Caddy's IP (not visitor's IP)
gcloud logging read 'resource.type="http_load_balancer"' --freshness=10m --limit=5 \
  --format='table(httpRequest.remoteIp,httpRequest.requestUrl,httpRequest.status)'
```

**Expected LB log IP breakdown:**

| `REMOTE_IP` | Request | Status | Source |
| :--- | :--- | :--- | :--- |
| `<CADDY_VM_IP>` | `api.<ORIGIN>/api/tenant?domain=api.caddy-a...` | `200` / `404` | `wl-caddy` VM (`ask` check) |
| `<CLOUD_RUN_EGRESS_IP>` | `api.<ORIGIN>/api/tenant?domain=app...` & `/api/items` | `200` | `nextjs-frontend` (Cloud Run SSR) |
| `<VISITOR_IP>` | `app.<ORIGIN>/` | `200` | Direct visitor IP |

---

## Cleanup

Delete the `*.caddy`, `caddy-a`, and `caddy-b` DNS records **first**, then:

```bash
gcloud compute instances delete wl-caddy --zone="$ZONE"
gcloud compute addresses delete wl-caddy-ip --region="$REGION"
gcloud compute firewall-rules delete wl-allow-web wl-allow-iap-ssh
gcloud iam service-accounts delete "wl-caddy@${SA}"
```

*(Optional: remove `wl-proxy-secret`, disable `deploy-wl-api` / `deploy-wl-web`, and re-enable `deploy-backend` / `frontend-ciicd` if restoring the previous demo.)*
