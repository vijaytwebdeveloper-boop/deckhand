#!/usr/bin/env bash
# Installs or updates Deckhand on a Linux server. Run it again to update: apps and data stay.
#   sudo ./install.sh [panel.example.com]
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

die() { echo "Error: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run this with sudo"
[ "$(uname -s)" = Linux ] || die "this needs a Linux server"

if ! command -v docker >/dev/null; then
  echo "Docker is not installed. Installing it with Docker's own script (get.docker.com)."
  command -v curl >/dev/null || die "install curl first"
  script=$(mktemp)
  curl -fsSL https://get.docker.com -o "$script"
  sh "$script"
  rm -f "$script"
fi
docker info >/dev/null 2>&1 || die "Docker is installed but not running"
docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing (package docker-compose-plugin)"

umask 077
value() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1; }
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
secret=$(value SECRET_KEY); code=$(value SETUP_CODE); domain=${1-$(value PANEL_DOMAIN)}
if [ -z "$secret" ] && [ -e data/deckhand.db ]; then die ".env is missing, but data exists. Restore the old .env: saved variables cannot be read without its SECRET_KEY."; fi
if ! [[ "$domain" =~ ^((http://)?[A-Za-z0-9.-]+)?$ ]]; then die "'$domain' is not a domain name"; fi

# Ports 80 and 443 must be free, unless our own proxy holds them.
if [ -z "$(docker ps -q --filter name=^deckhand-proxy$)" ] && command -v ss >/dev/null; then
  for port in 80 443; do
    [ -z "$(ss -Hltn "sport = :$port")" ] || die "port $port is in use. Stop the other web server (nginx, apache, Coolify) first."
  done
fi

cat > .env.new <<ENV
SECRET_KEY=${secret:-$(random 32)}
SETUP_CODE=${code:-$(random 12)}
PANEL_DOMAIN=$domain
ENV
mv .env.new .env

mkdir -p data/caddy
[ -e data/caddy/Caddyfile ] || echo "# Written by Deckhand on its first start" > data/caddy/Caddyfile

docker compose up --detach --build --remove-orphans

echo -n "Waiting for the panel"
for _ in $(seq 60); do
  if [ "$(docker inspect -f '{{.State.Health.Status}}' deckhand-panel 2>/dev/null)" = healthy ]; then ok=1; break; fi
  echo -n .; sleep 1
done
echo
[ "${ok:-}" ] || { docker logs --tail 30 deckhand-panel; die "the panel did not start"; }

if [ -n "$domain" ]; then
  case "$domain" in http://*) echo "Panel:      $domain" ;; *) echo "Panel:      https://$domain" ;; esac
else
  echo "Panel:      only from this server, on http://127.0.0.1:8000"
  echo "            From your computer: ssh -L 8000:127.0.0.1:8000 <user>@<server>, then open http://localhost:8000"
fi
echo "Setup code: $(value SETUP_CODE)   (needed once, to choose the password)"
