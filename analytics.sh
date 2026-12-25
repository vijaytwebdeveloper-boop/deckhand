#!/usr/bin/env bash
# Lets the proxy add the Google Analytics tag to pages: builds Caddy with one more module and starts it in place of the standard one.
# Takes some minutes and about 1.5 GB of memory; the apps keep running and are only unreachable for a moment at the end.
# Extra arguments go to docker compose, for example: bash analytics.sh --env-file other.env -f compose.yml -f more.yml
set -euo pipefail
cd "$(dirname "$0")"
env=.env; args=("$@")
for i in "${!args[@]}"; do [ "${args[$i]}" != --env-file ] || env=${args[$((i + 1))]}; done
[ -f "$env" ] || { echo "Error: $env is missing. Run install.sh first." >&2; exit 1; }
docker build --tag deckhand-caddy proxy
docker run --rm deckhand-caddy caddy list-modules | grep -q replace_response || { echo "Error: the new proxy lacks the module" >&2; exit 1; }
grep -q '^PROXY_IMAGE=' "$env" || echo 'PROXY_IMAGE=deckhand-caddy' >> "$env"
docker compose "$@" up --detach --no-deps proxy
echo "Done. Google Analytics can be switched on in the panel now."
