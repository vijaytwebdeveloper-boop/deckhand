#!/usr/bin/env bash
# Runs get.sh with a pretend download. Nothing is installed.
set -u
here=$(cd "$(dirname "$0")/.." && pwd); failed=0
check() { # name, expected text, expected exit code, setup commands, condition afterwards, [arguments]
  local d out code name=$1 text=$2 want=$3 setup=$4 after=$5; shift 5
  d=$(mktemp -d); mkdir -p "$d/bin" "$d/pack/deckhand-main/src"; echo new > "$d/pack/deckhand-main/src/server.js"
  printf 'echo "install:$*"\n' > "$d/pack/deckhand-main/install.sh"; mkdir "$d/pack/deckhand-main/public"
  put() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$d/bin/$1"; chmod +x "$d/bin/$1"; }
  put id 'echo 0'; put uname 'echo Linux'; put docker ''; put curl "tar -cz -C '$d/pack' deckhand-main"
  eval "$setup"
  out=$(PATH="$d/bin:$PATH" DECKHAND_DIR="$d/to" bash -s -- "$@" < "$here/get.sh" 2>&1); code=$?
  if [ "$code" = "$want" ] && [[ "$out" == *"$text"* ]] && eval "$after"; then echo "ok   $name"; else echo "FAIL $name (exit $code)"; echo "$out" | sed 's/^/     /'; failed=1; fi
  rm -rf "$d"
}
old='mkdir -p "$d/to/src" "$d/to/data"; echo x > "$d/to/install.sh"; echo old > "$d/to/src/server.js"; echo old > "$d/to/src/gone.js"; echo S=1 > "$d/to/.env"; echo rows > "$d/to/data/db"'
check "new: a free address" "install:auto" 0 '' '[ -f "$d/to/src/server.js" ]'
check "new: own domain" "install:panel.example.com" 0 '' true panel.example.com
check "update: keeps data, settings and address" "install:" 0 "$old" '[[ "$out" != *install:auto* ]] && [ "$(cat "$d/to/.env" "$d/to/data/db" "$d/to/src/server.js" | tr "\n" " ")" = "S=1 rows new " ] && [ ! -e "$d/to/src/gone.js" ]'
check "folder of somebody else" "holds something else" 1 'mkdir "$d/to"; echo mine > "$d/to/file"' '[ "$(ls "$d/to")" = file ]'
check "already runs from another folder" "already runs here" 1 'put docker "echo abc"' '[ ! -e "$d/to" ]'
check "download fails: nothing changes" "download failed" 1 "$old"'; put curl "exit 22"' '[ -e "$d/to/src/gone.js" ]'
exit $failed
