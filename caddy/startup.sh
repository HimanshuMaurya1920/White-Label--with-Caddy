#!/bin/bash
# Startup script for the production VMs (section 13). Google runs it as root at every boot.
set -euo pipefail

BUCKET=$(curl -sf -H "Metadata-Flavor: Google" \
  http://metadata.google.internal/computeMetadata/v1/instance/attributes/wl-bucket)

# 1. Our Caddy build, its config, and the settings with the secrets (readable by root only)
id caddy >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/caddy --shell /usr/sbin/nologin caddy
mkdir -p /etc/caddy
gcloud storage cp "gs://$BUCKET/caddy-redis" /tmp/caddy-redis
gcloud storage cp "gs://$BUCKET/Caddyfile" /etc/caddy/Caddyfile
install -m 755 /tmp/caddy-redis /usr/local/bin/caddy
rm -f /tmp/caddy-redis
chmod 644 /etc/caddy/Caddyfile
install -m 600 /dev/null /etc/caddy/caddy.env
gcloud secrets versions access latest --secret=wl-caddy-env > /etc/caddy/caddy.env

# 2. Caddy stops if Redis is unreachable when it starts, so keep trying
cat > /etc/systemd/system/caddy.service <<'EOF'
[Unit]
Description=Caddy
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=notify
User=caddy
Group=caddy
EnvironmentFile=/etc/caddy/caddy.env
ExecStart=/usr/local/bin/caddy run --config /etc/caddy/Caddyfile
Restart=always
RestartSec=5
TimeoutStopSec=30
LimitNOFILE=1048576
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE
EOF

systemctl daemon-reload
systemctl restart --no-block caddy

