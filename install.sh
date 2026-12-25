#!/usr/bin/env bash
# Installs or updates Deckhand on a Linux server. Run it again to update: apps and data stay.
#   sudo ./install.sh panel.example.com   with your own domain
#   sudo ./install.sh auto                without one: free addresses below <ip>.sslip.io, with HTTPS
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

die() { echo "Error: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run this with sudo"
[ "$(uname -s)" = Linux ] || die "this needs a Linux server"

MIN_DOCKER=24
# Installs the first of the given packages that this system has.
add_package() {
  for name in "$@"; do
    if command -v apt-get >/dev/null; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$name"
    elif command -v dnf >/dev/null; then dnf install -y -q "$name"
    elif command -v yum >/dev/null; then yum install -y -q "$name"
    elif command -v zypper >/dev/null; then zypper -q install -y "$name"
    else return 1; fi >/dev/null 2>&1 && return 0
  done
  return 1
}

if command -v docker >/dev/null; then
  echo "Docker is already installed: $(docker --version)"
  case "$(readlink -f "$(command -v docker)")" in */snap*) die "Docker from snap cannot be used here. Remove it (snap remove docker) and run this again: it installs the normal one." ;; esac
else
  echo "Docker is not installed. Installing the latest version with Docker's own script (get.docker.com)."
  command -v curl >/dev/null || { echo "Installing curl"; add_package curl; } || die "could not install curl"
  script=$(mktemp)
  curl -fsSL https://get.docker.com -o "$script" || die "could not download Docker's script. Check the internet connection."
  sh "$script" || die "Docker's script failed. Install Docker by hand (https://docs.docker.com/engine/install/), then run this again."
  rm -f "$script"
  command -v docker >/dev/null || die "Docker was not installed. See https://docs.docker.com/engine/install/"
fi
if ! docker info >/dev/null 2>&1; then
  echo "Starting Docker"
  if command -v systemctl >/dev/null; then systemctl enable --now docker >/dev/null 2>&1 || true; else service docker start >/dev/null 2>&1 || true; fi
  for _ in $(seq 15); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || die "Docker is installed but does not start. See: journalctl -u docker"
fi
# Updating restarts Docker, and with it every running container: that stays the owner's decision.
version=$(docker version --format '{{.Server.Version}}')
[ "${version%%.*}" -ge "$MIN_DOCKER" ] 2>/dev/null || die "Docker $version is too old, version $MIN_DOCKER or newer is needed. Updating it restarts your running containers: https://docs.docker.com/engine/install/"
if ! docker compose version >/dev/null 2>&1; then
  echo "Installing the Docker Compose plugin"
  add_package docker-compose-plugin docker-compose-v2 docker-compose || true
  docker compose version >/dev/null 2>&1 || die "could not install the Docker Compose plugin: https://docs.docker.com/compose/install/linux/"
fi

if [ -r /proc/meminfo ]; then
  memory=$(awk '/^(MemTotal|SwapTotal):/ { kb += $2 } END { print int(kb / 1024) }' /proc/meminfo)
  if [ "$memory" -lt 1900 ]; then
    echo "Note: this server has $memory MB of memory and swap together. The panel is fine with that, but building a Next.js app may run out."
    echo "      To add 2 GB of swap: fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab"
  fi
fi

umask 077
value() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | tail -1; }
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
secret=$(value SECRET_KEY); code=$(value SETUP_CODE); domain=${1-$(value PANEL_DOMAIN)}; apps=$(value APPS_DOMAIN); proxy=$(value PROXY_IMAGE)
if [ "$domain" = auto ]; then
  ip=$(curl -4fsS -m 10 https://api.ipify.org || curl -4fsS -m 10 https://ifconfig.me/ip || true)
  [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "could not find this server's public IP address. Give a domain instead: sudo bash install.sh panel.example.com"
  apps=${ip//./-}.sslip.io; domain=panel.$apps
fi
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
APPS_DOMAIN=$apps
${proxy:+PROXY_IMAGE=$proxy}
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
  echo "            Ports 80 and 443 must be open in your cloud provider's firewall."
else
  echo "Panel:      only from this server, on http://127.0.0.1:8000"
  echo "            From your computer: ssh -L 8000:127.0.0.1:8000 <user>@<server>, then open http://localhost:8000"
fi
echo "Setup code: $(value SETUP_CODE)   (needed once, to choose the password)"
