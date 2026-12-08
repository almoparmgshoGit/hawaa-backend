#!/usr/bin/env bash
# One-shot setup of the hawaa-api server (Ubuntu, no Docker): Node 24, PostgreSQL, .env, build, migrations,
# systemd service, Nginx, HTTPS. Safe to run again: finished steps are skipped and existing secrets are kept.
#
#   cd /opt/hawaa-api && sudo bash deploy/setup-api.sh
#
# Answers can be given up front instead of typed:
#   API_DOMAIN=api.example.com ADMIN_SERVER_IP=1.2.3.4 ADMIN_DOMAIN=admin.example.com EMAIL=you@example.com sudo -E bash deploy/setup-api.sh
set -euo pipefail

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
ENV_FILE="$APP_DIR/.env"
APP_USER=hawaa
UPLOADS=/var/lib/hawaa/uploads
DB_NAME=hawaa
DB_USER=hawaa

step() { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m    ✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m    ! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash deploy/setup-api.sh"
[ -f "$APP_DIR/package.json" ] || die "run from the hawaa-api folder"
export DEBIAN_FRONTEND=noninteractive

# ── .env helpers (values are written exactly; a commented "# KEY=" line is replaced in place) ──
get_env() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/' || true; }
set_env() {
  K="$1" V="$2" awk 'BEGIN{d=0} { if (!d && $0 ~ ("^# ?" ENVIRON["K"] "=|^" ENVIRON["K"] "=")) { print ENVIRON["K"] "=" ENVIRON["V"]; d=1 } else print }
    END { if (!d) print ENVIRON["K"] "=" ENVIRON["V"] }' "$ENV_FILE" > "$ENV_FILE.tmp"
  cat "$ENV_FILE.tmp" > "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
}
ask() { # ask VAR "question" [default]
  local cur="${!1:-}"; [ -n "$cur" ] && return
  local def="${3:-}" ans
  read -rp "$2${def:+ [$def]}: " ans
  printf -v "$1" '%s' "${ans:-$def}"
}
secret() { openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n'; }
is_placeholder() { [ -z "$1" ] || [[ "$1" == *example.com* ]] || [[ "$1" == *CHANGE_ME* ]] || [[ "$1" == *HOST.REGION* ]] || [[ "$1" == "203.0.113.10" ]]; }

# ── 0. answers ──
step "Settings"
[ -f "$ENV_FILE" ] || cp "$APP_DIR/.env.production.example" "$ENV_FILE"
cur=$(get_env API_DOMAIN);      is_placeholder "$cur" || API_DOMAIN=${API_DOMAIN:-$cur}
cur=$(get_env ADMIN_SERVER_IP); is_placeholder "$cur" || ADMIN_SERVER_IP=${ADMIN_SERVER_IP:-$cur}
ask API_DOMAIN "API domain (DNS A record must point to this server), e.g. api.hawaa.sa"
[ -n "$API_DOMAIN" ] || die "API domain is required"
ask ADMIN_SERVER_IP "Dashboard server public IP (Enter = not known yet, admin API stays closed)"
ask ADMIN_DOMAIN "Dashboard domain, e.g. admin.hawaa.sa (Enter = skip)"
ask EMAIL "Email for the HTTPS certificate (Let's Encrypt notices)"
[ -n "$EMAIL" ] || die "email is required"

# ── 1. packages ──
step "System packages"
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg git nginx certbot python3-certbot-nginx openssl >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
ok "node $(node -v)"

if ! command -v pg_ctlcluster >/dev/null || ! ls /etc/postgresql/*/main >/dev/null 2>&1; then
  apt-get install -y -qq postgresql-common >/dev/null
  if /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null 2>&1 && apt-get install -y -qq postgresql-17 >/dev/null 2>&1; then
    ok "PostgreSQL 17 installed"
  else
    warn "PostgreSQL 17 repo unavailable — installing Ubuntu's PostgreSQL"
    apt-get install -y -qq postgresql >/dev/null
  fi
fi
systemctl enable --now postgresql >/dev/null
ok "PostgreSQL running ($(sudo -u postgres psql -tAc 'show server_version'))"

# ── 2. user + folders ──
step "App user and folders"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$UPLOADS" && chown -R "$APP_USER:$APP_USER" /var/lib/hawaa
git config --global --get-all safe.directory 2>/dev/null | grep -qx "$APP_DIR" || git config --global --add safe.directory "$APP_DIR"
ok "user $APP_USER, uploads in $UPLOADS"

# ── 3. database ──
step "Database"
url=$(get_env DATABASE_URL)
if [[ "$url" =~ ^postgresql://$DB_USER:([0-9a-f]+)@127\.0\.0\.1:5432/$DB_NAME$ ]]; then
  DB_PASS=${BASH_REMATCH[1]}
else
  DB_PASS=$(openssl rand -hex 24)
fi
sudo -u postgres psql -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = '$DB_USER') THEN ALTER ROLE $DB_USER LOGIN PASSWORD '$DB_PASS';
  ELSE CREATE ROLE $DB_USER LOGIN PASSWORD '$DB_PASS'; END IF;
END \$\$;
SQL
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'" | grep -q 1 \
  || sudo -u postgres createdb -O "$DB_USER" "$DB_NAME"
DB_URL="postgresql://$DB_USER:$DB_PASS@127.0.0.1:5432/$DB_NAME"
set_env DATABASE_URL "\"$DB_URL\""
set_env DIRECT_DATABASE_URL "\"$DB_URL\""
psql "$DB_URL" -tAc 'select 1' >/dev/null && ok "database $DB_NAME reachable"

# ── 4. .env ──
step "Environment (.env)"
set_env NODE_ENV production
set_env PORT 4000
set_env TRUST_PROXY 1
set_env UPLOAD_DIR "$UPLOADS"
set_env API_DOMAIN "$API_DOMAIN"
[ -n "$ADMIN_SERVER_IP" ] && set_env ADMIN_SERVER_IP "$ADMIN_SERVER_IP"
[ -n "$ADMIN_DOMAIN" ] && set_env CORS_ORIGINS "https://$ADMIN_DOMAIN"
is_placeholder "$(get_env CORS_ORIGINS)" && set_env CORS_ORIGINS ""
for k in JWT_ACCESS_SECRET ADMIN_JWT_ACCESS_SECRET OTP_HMAC_SECRET REFRESH_TOKEN_PEPPER PAYMENT_WEBHOOK_SECRET DASHBOARD_PROXY_SECRET; do
  [ -n "$(get_env "$k")" ] || { set_env "$k" "$(secret)"; ok "generated $k"; }
done
if [ -z "$(get_env DATA_ENCRYPTION_KEY)" ]; then
  set_env DATA_ENCRYPTION_KEY "$(openssl rand -base64 32)"
  ok "generated DATA_ENCRYPTION_KEY (fine for a new database)"
fi
chown "$APP_USER:$APP_USER" "$ENV_FILE" && chmod 600 "$ENV_FILE"

# ── 5. build + migrate + seed ──
step "Install, build, migrate"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
cd "$APP_DIR"
as_app() { sudo -u "$APP_USER" -H "$@"; }
as_app npm ci --no-audit --no-fund --loglevel=error
as_app npm run build --silent
as_app npx prisma migrate deploy
as_app npm run db:seed --silent
ok "build + migrations + seed done"

# ── 6. systemd ──
step "Service (systemd)"
sed -e "s|/opt/hawaa-api|$APP_DIR|g" -e "s|/var/lib/hawaa/uploads|$UPLOADS|g" deploy/hawaa-api.service > /etc/systemd/system/hawaa-api.service
systemctl daemon-reload
systemctl enable hawaa-api >/dev/null 2>&1
systemctl restart hawaa-api
for i in $(seq 1 20); do curl -fs http://127.0.0.1:4000/api/v1/health >/dev/null && break; sleep 1; done
curl -fs http://127.0.0.1:4000/api/v1/health >/dev/null || { journalctl -u hawaa-api -n 40 --no-pager; die "API did not start (log above)"; }
ok "hawaa-api running on 127.0.0.1:4000"

# ── 7. firewall + nginx + https ──
step "Firewall, Nginx, HTTPS"
ufw allow OpenSSH >/dev/null; ufw allow 'Nginx Full' >/dev/null; ufw --force enable >/dev/null
cp deploy/nginx-proxy-snippet.conf /etc/nginx/snippets/hawaa-proxy.conf
if [ -n "$ADMIN_SERVER_IP" ]; then
  sed -e "s/api.example.com/$API_DOMAIN/" -e "s/203.0.113.10/$ADMIN_SERVER_IP/" deploy/nginx-api.conf > /etc/nginx/sites-available/hawaa-api
else
  sed -e "s/api.example.com/$API_DOMAIN/" -e "/allow 203.0.113.10;/d" deploy/nginx-api.conf > /etc/nginx/sites-available/hawaa-api
  warn "admin API closed to everyone until you re-run with ADMIN_SERVER_IP"
fi
ln -sf /etc/nginx/sites-available/hawaa-api /etc/nginx/sites-enabled/hawaa-api
rm -f /etc/nginx/sites-enabled/default
nginx -t -q || die "nginx config test failed"
systemctl enable --now nginx >/dev/null 2>&1 && systemctl reload nginx
if certbot --nginx -d "$API_DOMAIN" --redirect -m "$EMAIL" --agree-tos -n --keep-until-expiring >/dev/null 2>&1; then
  ok "HTTPS ready: https://$API_DOMAIN"
else
  warn "HTTPS certificate failed — check that $API_DOMAIN points to this server's IP, then re-run this script"
fi

# ── 8. backups ──
step "Daily database backup"
mkdir -p /var/backups/hawaa && chown postgres:postgres /var/backups/hawaa
cat > /etc/cron.d/hawaa-backup <<'CRON'
30 2 * * * postgres pg_dump -Fc hawaa -f /var/backups/hawaa/db-$(date +\%F).dump && find /var/backups/hawaa -name 'db-*' -mtime +14 -delete
45 2 * * * root tar czf /var/backups/hawaa/uploads-$(date +\%F).tgz -C /var/lib/hawaa/uploads . && find /var/backups/hawaa -name 'uploads-*' -mtime +14 -delete
CRON
ok "backups at 02:30 in /var/backups/hawaa (copy them off this server!)"

# ── done ──
step "Done"
curl -fs "https://$API_DOMAIN/api/v1/health" >/dev/null 2>&1 && ok "https://$API_DOMAIN/api/v1/health OK" || warn "public health check failed (DNS/HTTPS?)"
echo
echo "  DASHBOARD_PROXY_SECRET (put the same value in the dashboard server's .env):"
echo "  $(get_env DASHBOARD_PROXY_SECRET)"
echo
echo "  Owner admin account (first time only):"
echo "  cd $APP_DIR && sudo -u $APP_USER -H npm run admin:create -- --email you@example.com --name \"Name\""
echo
echo "  Logs: journalctl -u hawaa-api -f     Update: git pull && sudo bash deploy/setup-api.sh"
