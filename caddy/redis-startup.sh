#!/bin/bash
# Startup script for the Redis VM (section 13). Google runs it as root at every boot.
set -euo pipefail

# 1. Install Redis from Debian
if ! command -v redis-server >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -qy redis-server
fi

# 2. Read the password. Wait if the permission has not applied yet.
until PASSWORD=$(gcloud secrets versions access latest --secret=wl-redis-password); do
  sleep 10
done

# 3. Our settings. The firewall allows only the Caddy VMs to connect.
# appendonly: keep the data after a restart. noeviction: never drop a certificate.
install -m 640 -o root -g redis /dev/null /etc/redis/wl.conf
cat > /etc/redis/wl.conf <<EOF
bind 0.0.0.0
port 6379
requirepass $PASSWORD
appendonly yes
maxmemory 400mb
maxmemory-policy noeviction
EOF

grep -qx 'include /etc/redis/wl.conf' /etc/redis/redis.conf \
  || echo 'include /etc/redis/wl.conf' >> /etc/redis/redis.conf

systemctl enable redis-server
systemctl restart redis-server

