#!/usr/bin/env bash
#
# Ordin Core — staging redeploy script
# Server: <SERVER_IP>   App root: /var/www/ordincore-staging
#
# Usage (on the server, as root):
#   cd /var/www/ordincore-staging && sudo bash deployment/deploy.sh
#
# This is a CODE-ONLY redeploy (pull + build + migrate + restart). It does NOT
# reset or re-seed the database. Mirrors the live deploy.sh, but pointed at
# the staging app root, its own pm2 process and its own docroot -- staging had
# been running a literal copy of the LIVE script (wrong APP_ROOT, wrong pm2
# process name, wrong docroot, and an unused landing-page publish step), so
# every staging deploy this session had to be hand-run step by step instead.

set -euo pipefail

APP_ROOT="/var/www/ordincore-staging"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }

# Must be root (pm2 runs the staging process as root too; see note below)
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root:  sudo bash deployment/deploy.sh"
  exit 1
fi

cd "$APP_ROOT"

log "Fixing repo ownership (deploy user vs root-owned files from past manual sudo steps)"
chown -R deploy:deploy "$APP_ROOT" 2>/dev/null || true

log "Pulling latest code (main)"
git fetch origin main
git reset --hard origin/main

# ---------- Backend ----------
log "Backend: install"
cd "$APP_ROOT/backend"
npm install

# Same permissions quirk as the live script: freshly-installed .bin scripts
# can land without the execute bit on this server.
log "Backend: fixing node_modules/.bin permissions"
chmod -R 755 node_modules/.bin

log "Backend: build"
npm run build

log "Backend: run migrations"
npm run db:migrate

log "Backend: restart pm2 (ordincore-api-staging)"
pm2 restart ordincore-api-staging --update-env

# ---------- Frontend ----------
log "Frontend: install + build"
cd "$APP_ROOT/frontend"
npm install --legacy-peer-deps
chmod -R 755 node_modules/.bin
npm run build

# Publish the built SPA to the staging Apache docroot.
FRONTEND_DOCROOT="/home/ordin/public_html/staging.ordincore.co.uk"
if [[ -d "$FRONTEND_DOCROOT" ]]; then
  log "Frontend: publish to staging docroot ($FRONTEND_DOCROOT)"
  rsync -a --delete "$APP_ROOT/frontend/dist/" "$FRONTEND_DOCROOT/"
else
  echo "WARNING: $FRONTEND_DOCROOT not found — frontend NOT published."
fi

# No separate landing-page/marketing docroot for staging -- staging.ordincore.co.uk
# is the app only, unlike live's ordincore.co.uk root domain. Deliberately omitted.

# ---------- Web server reload (best-effort) ----------
log "Reloading web server (best-effort)"
( httpd -t 2>/dev/null && systemctl reload httpd 2>/dev/null && echo "httpd reloaded" ) \
  || ( apachectl -t 2>/dev/null && apachectl graceful 2>/dev/null && echo "apache gracefully reloaded" ) \
  || ( nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null && echo "nginx reloaded" ) \
  || echo "web server reload skipped (static files are served directly)"

log "Done. Quick health check:"
pm2 list
curl -s -o /dev/null -w 'staging health: %{http_code}\n' http://localhost:3002/health || true
echo
echo "Tail backend logs with:  pm2 logs ordincore-api-staging --lines 50"
