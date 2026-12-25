#!/usr/bin/env bash
# Runs install.sh with pretend system programs. Nothing is installed.
set -u
here=$(cd "$(dirname "$0")/.." && pwd); failed=0
check() { # name, expected text, expected exit code, setup commands, [install.sh argument]
  local d; d=$(mktemp -d); mkdir "$d/bin" "$d/app"; cp "$here/install.sh" "$d/app/"
  export D=$d
  put() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$d/bin/$1"; chmod +x "$d/bin/$1"; }
  put id 'echo 0'; put uname 'echo Linux'; put sleep ''; put ss ''; put systemctl 'touch "$D/started"'
  put apt-get 'echo "apt-get $*" >> "$D/log"; case "$*" in *docker-compose-plugin*) touch "$D/compose";; esac'
  put curl 'echo "curl $*" >> "$D/log"; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done; echo "mv \"$D/docker.off\" \"$D/bin/docker\"; touch \"$D/compose\"" > "$out"'
  put docker 'echo "docker $*" >> "$D/log"
case "$*" in
  --version) echo "Docker version 29.0.0" ;;
  info) [ -e "$D/started" ] ;;
  "version --format"*) cat "$D/version" 2>/dev/null || echo 29.0.0 ;;
  "compose version") [ -e "$D/compose" ] ;;
  inspect*) echo healthy ;;
esac'
  touch "$d/started" "$d/compose"
  eval "$4"
  for t in awk bash basename cat chmod cut dirname grep head ln mkdir mktemp mv od readlink rm sed seq sh tail touch tr; do [ -e "$d/bin/$t" ] || ln -s "$(command -v $t)" "$d/bin/$t"; done
  local out code; out=$(PATH="$d/bin" "$BASH" "$d/app/install.sh" ${5+"$5"} 2>&1); code=$?
  if [ "$code" = "$3" ] && [[ "$out" == *"$2"* ]] && eval "${6:-true}"; then echo "ok   $1"; else echo "FAIL $1 (exit $code)"; echo "$out" | sed 's/^/     /'; failed=1; fi
  rm -rf "$d"
}
check "Docker missing: latest is installed" "Installing the latest version" 0 'mv "$d/bin/docker" "$d/docker.off"; rm "$d/compose"' panel.example.com 'grep -q "curl.*get.docker.com" "$d/log" && grep -q "compose up" "$d/log"' &
check "Docker there: not installed again" "already installed" 0 '' panel.example.com '! grep -q "^curl" "$d/log"' &
check "Docker too old: says so" "too old" 1 'echo 20.10.7 > "$d/version"' &
check "Docker not running: started" "Starting Docker" 0 'rm "$d/started"' &
check "Compose missing: installed" "Installing the Docker Compose plugin" 0 'rm "$d/compose"' &
check "port in use" "port 80 is in use" 1 'put ss "echo LISTEN"' &
check "auto: address from the public IP" "https://panel.1-2-3-4.sslip.io" 0 'put curl "echo 1.2.3.4"' auto 'grep -q "^APPS_DOMAIN=1-2-3-4.sslip.io$" "$d/app/.env"' &
check "bad domain" "is not a domain name" 1 '' 'x;reboot' &
check "second run keeps the secrets" "https://a.example.com" 0 'printf "SECRET_KEY=keep\nSETUP_CODE=me\nPANEL_DOMAIN=a.example.com\n" > "$d/app/.env"' &
wait
exit $failed
