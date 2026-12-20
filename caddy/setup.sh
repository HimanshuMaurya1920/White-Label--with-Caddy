#!/bin/bash
# Run on the VM. Safe to run again, for example to switch from staging to production.
# sudo ./setup.sh <project> <origin domain> <email> <staging|production> [app_host] [api_host]
set -euo pipefail
PROJECT=$1 ORIGIN_DOMAIN=$2 EMAIL=$3 MODE=$4
APP_HOST=${5:-app.$ORIGIN_DOMAIN}
API_HOST=${6:-api.$ORIGIN_DOMAIN}
cd "$(dirname "$0")"

case $MODE in
  staging) CA=https://acme-staging-v02.api.letsencrypt.org/directory ;;
  production) CA=https://acme-v02.api.letsencrypt.org/directory ;;
  *) echo "last argument must be staging or production" >&2; exit 1 ;;
esac

# 1. Install Caddy from its official package repository
if ! command -v caddy >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -qy debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
    > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -qy caddy
fi

# 2. Settings and secret, readable by root only. During a rotation ("old,new") use the last value.
SECRET=$(gcloud secrets versions access latest --secret=wl-proxy-secret --project="$PROJECT")
install -m 600 /dev/null /etc/caddy/caddy.env
cat > /etc/caddy/caddy.env <<EOF
APP_HOST=$APP_HOST
API_HOST=$API_HOST
ACME_EMAIL=$EMAIL
ACME_CA=$CA
PROXY_SECRET=${SECRET##*,}
EOF

# 3. The packaged service prints its environment to the log at startup, so replace that command
mkdir -p /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/override.conf <<'EOF'
[Service]
EnvironmentFile=/etc/caddy/caddy.env
ExecStart=
ExecStart=/usr/bin/caddy run --config /etc/caddy/Caddyfile
EOF

# 4. Check the config before using it
set -a; . /etc/caddy/caddy.env; set +a
caddy validate --adapter caddyfile --config ./Caddyfile
install -m 644 ./Caddyfile /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable caddy
systemctl restart caddy
systemctl --no-pager --lines=0 status caddy

