#!/usr/bin/env bash
# Downloads Deckhand to /opt/deckhand and installs it. Run it again to update: apps, data and .env stay.
#   curl -fsSL https://raw.githubusercontent.com/vijaytwebdeveloper-boop/deckhand/main/get.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/vijaytwebdeveloper-boop/deckhand/main/get.sh | sudo bash -s -- panel.example.com
# Without a domain a new panel gets a free address below <ip>.sslip.io. DECKHAND_DIR and DECKHAND_REF choose another folder or version.
set -euo pipefail

# Everything is in a function, so a download that breaks off halfway runs nothing.
main() {
  local dir=${DECKHAND_DIR:-/opt/deckhand} ref=${DECKHAND_REF:-main} new
  die() { echo "Error: $*" >&2; exit 1; }
  [ "$(id -u)" = 0 ] || die "run this with sudo"
  [ "$(uname -s)" = Linux ] || die "this needs a Linux server"
  command -v tar >/dev/null || die "tar is missing. Install it, then run this again."
  if [ -e "$dir" ] && { [ ! -f "$dir/install.sh" ] || [ ! -f "$dir/src/server.js" ]; } && [ -n "$(ls -A "$dir")" ]; then die "$dir holds something else. Choose another folder with DECKHAND_DIR."; fi
  # A second panel would fight with the first one over its containers and ports.
  if command -v docker >/dev/null && [ ! -f "$dir/.env" ] && [ -n "$(docker ps -aq --filter name=^deckhand-panel$ 2>/dev/null)" ]; then
    die "Deckhand already runs here from another folder. Update it there, or name that folder with DECKHAND_DIR."
  fi
  new=$(mktemp -d); trap "rm -rf '$new'" EXIT
  echo "Downloading Deckhand ($ref)"
  curl -fsSL "https://codeload.github.com/vijaytwebdeveloper-boop/deckhand/tar.gz/$ref" | tar -xz -C "$new" --strip-components=1 || die "the download failed"
  [ -f "$new/install.sh" ] || die "the download is incomplete"
  mkdir -p "$dir"
  # Program folders are replaced as a whole; data/ and .env are not part of the download.
  rm -rf "$dir/src" "$dir/public"
  cp -R "$new/." "$dir/"
  if [ $# -eq 0 ] && [ ! -f "$dir/.env" ]; then set -- auto; fi
  bash "$dir/install.sh" "$@" </dev/null
  echo "Installed in $dir. To update, run the same command again."
}
main "$@"
