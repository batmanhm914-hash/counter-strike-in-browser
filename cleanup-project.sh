#!/usr/bin/env bash
# cleanup-project.sh -- remove backup files and leftovers from the project, safely.
#
#   bash cleanup-project.sh            list what WOULD be removed (changes nothing)
#   bash cleanup-project.sh --apply    move it all into a trash folder next to the project (reversible), then check the project
#   bash cleanup-project.sh --purge    permanently delete the trash folders made by --apply
#
# What it removes:
#   1. backup copies  <file>.<anything>  where <file> (js, css, html, json, glb ...) still exists next to it
#      (index.html.keybackup, main.js.graphics-...bak, Bot.js.pre-ragdoll, ak47.glb.backup ...)
#   2. backup directories (backup-phase1-..., *-backup, ...), editor / OS leftovers (*~, *.swp, *.orig, *.rej, .DS_Store ...)
#   3. one-off patch / debug scripts and test textures in the project root that nothing references
#
# What it NEVER touches: node_modules, .git, dist, the deployment (.github, functions, cloudflare-server/wrangler.jsonc,
# package.json, package-lock.json, vite.config.js, index.html, server.js, src/**/real files, public/**/real files, docs, tools),
# and any candidate whose name is still mentioned by a live file (it is then reported as "kept").

set -u
MODE="${1:---dry}"

# ---- must run from the project root ---------------------------------------------------------------------------
for f in package.json src/main.js vite.config.js cloudflare-server/src/index.js functions/_middleware.js; do
  [ -e "$f" ] || { echo "Run this from the project folder (missing $f)."; exit 1; }
done
ROOT="$(pwd)"
TRASH_BASE="$(dirname "$ROOT")/_cs_trash"

if [ "$MODE" = "--purge" ]; then
  ls -d "$TRASH_BASE"_* >/dev/null 2>&1 || { echo "No trash folders to delete."; exit 0; }
  du -sh "$TRASH_BASE"_* 2>/dev/null
  printf 'Delete these permanently? [y/N] '; read -r a
  [ "$a" = "y" ] && rm -rf "$TRASH_BASE"_* && echo "Deleted." || echo "Cancelled."
  exit 0
fi
[ "$MODE" = "--dry" ] || [ "$MODE" = "--apply" ] || { echo "Usage: bash cleanup-project.sh [--apply | --purge]"; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
CAND="$TMP/candidates"; : > "$CAND"

PRUNE=( -path ./node_modules -o -path ./.git -o -path ./dist -o -path ./.wrangler -o -path ./cloudflare-server/node_modules )

# ---- 1. <file>.<suffix> backups whose original still exists ------------------------------------------------------
find . \( "${PRUNE[@]}" \) -prune -o -type f -print | while IFS= read -r p; do
  name="$(basename "$p")"; dir="$(dirname "$p")"
  # <base>.<ext>.<suffix>  with a known extension for <base>.<ext>
  if [[ "$name" =~ ^(.+\.(js|mjs|cjs|css|html|json|jsonc|glb|gltf|toml|yml|yaml|md|py|sh|webp|png|jpg|svg))\.([^.].*)$ ]]; then
    base="${BASH_REMATCH[1]}"; suffix="${BASH_REMATCH[3]}"
    case "$suffix" in map|gz|br|d.ts) continue;; esac
    [ -f "$dir/$base" ] && echo "${p#./}" >> "$CAND"
  fi
done

# ---- 2. backup directories + editor / OS leftovers ---------------------------------------------------------------
find . \( "${PRUNE[@]}" \) -prune -o -type d \( -name 'backup-*' -o -name '*-backup' -o -name '*-backup-*' -o -name '_backup*' -o -name 'backups' -o -name '*.bak' \) -print -prune | sed 's#^\./##' >> "$CAND"
find . \( "${PRUNE[@]}" \) -prune -o -type f \( -name '*~' -o -name '*.swp' -o -name '*.orig' -o -name '*.rej' -o -name '*.bak' -o -name '.DS_Store' -o -name 'Thumbs.db' -o -name 'nohup.out' -o -name '*.log' \) -print | sed 's#^\./##' >> "$CAND"

# ---- 3. one-off root scripts / test textures (exact names, only if present) ---------------------------------------
for f in ak47_hand_fix.py fix_ak47.py install-hit-sync.py patch-phase1.py patch-phase2.py patch-phase3.py widen_ak_arms.py \
         diagnose_cs2.sh test_texture.webp test_texture_small.webp; do
  [ -e "$f" ] && echo "$f" >> "$CAND"
done

sort -u "$CAND" -o "$CAND"
# a candidate inside another candidate (a file in a backup directory) is covered by its parent
awk 'NR==FNR{a[NR]=$0;n=NR;next}{keep=1;for(i=1;i<=n;i++){if(a[i]!=$0 && index($0,a[i]"/")==1){keep=0;break}} if(keep)print}' "$CAND" "$CAND" > "$TMP/c2"; mv "$TMP/c2" "$CAND"

# ---- never remove anything a live file still mentions -------------------------------------------------------------
# live files = the places a build / deployment reads from, minus the candidates themselves
{ find src public tools docs functions cloudflare-server .github -type f 2>/dev/null; ls package.json package-lock.json vite.config.js index.html server.js wavedash.toml README.md ONLINE.md PROJECT.md 2>/dev/null; } \
  | sort -u > "$TMP/live_all"
grep -vxFf "$CAND" "$TMP/live_all" | grep -vFf <(sed 's#$#/#' "$CAND") > "$TMP/live" 2>/dev/null || cp "$TMP/live_all" "$TMP/live"
sed 's#.*/##' "$CAND" | sort -u > "$TMP/names"
: > "$TMP/referenced"
if [ -s "$TMP/names" ]; then
  # text files only (skip binaries such as glb / images / audio)
  grep -Iz -ohF -f "$TMP/names" $(tr '\n' ' ' < "$TMP/live" | sed 's/  */ /g') 2>/dev/null | tr '\0' '\n' | sort -u > "$TMP/referenced" || true
fi
KEEP="$TMP/keep"; : > "$KEEP"; REMOVE="$TMP/remove"; : > "$REMOVE"
while IFS= read -r c; do
  b="$(basename "$c")"
  if grep -qxF -- "$b" "$TMP/referenced"; then echo "$c" >> "$KEEP"; else echo "$c" >> "$REMOVE"; fi
done < "$CAND"

size_of() { du -sk "$1" 2>/dev/null | cut -f1; }
total=0
echo "=== Will be removed ($(wc -l < "$REMOVE") items) ==="
while IFS= read -r c; do
  k="$(size_of "$c")"; total=$((total + k)); printf '%8s KB  %s\n' "$k" "$c"
done < "$REMOVE"
echo "--- total: $((total / 1024)) MB"
if [ -s "$KEEP" ]; then
  echo; echo "=== Kept: still mentioned by a live file ==="; cat "$KEEP"
fi

if [ "$MODE" = "--dry" ]; then
  echo; echo "Nothing was changed. If the list looks right:  bash cleanup-project.sh --apply"
  exit 0
fi

# ---- apply: move to the trash (same relative paths, so anything can be put back) --------------------------------------
DEST="${TRASH_BASE}_$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"
while IFS= read -r c; do
  mkdir -p "$DEST/$(dirname "$c")"
  mv -- "$c" "$DEST/$c"
done < "$REMOVE"
echo; echo "Moved to: $DEST"

# ---- check the project still hangs together ---------------------------------------------------------------------------
echo; echo "=== Checking ==="
bad=0
for f in $(find src -name '*.js' -type f) server.js cloudflare-server/src/index.js functions/_middleware.js; do
  node --check "$f" >/dev/null 2>&1 || { echo "SYNTAX ERROR: $f"; bad=1; }
done
# every relative import in src must still resolve
node -e '
const fs=require("fs"),path=require("path");let miss=0;
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(p.endsWith(".js")){
  const t=fs.readFileSync(p,"utf8");for(const m of t.matchAll(/(?:import|export)[^"\x27;]*?from\s*["\x27](\.[^"\x27]+)["\x27]|import\(\s*["\x27](\.[^"\x27]+)["\x27]\s*\)/g)){
    const r=m[1]||m[2];if(!fs.existsSync(path.resolve(path.dirname(p),r))){console.log("MISSING IMPORT:",p,"->",r);miss=1}}}}})("src");
process.exit(miss);' || bad=1
if [ "$bad" = "0" ]; then
  echo "OK: every source file parses and every import resolves."
  echo "Next:  npm run build   (must finish without errors), then commit and push."
  echo "Put something back:  cp -r \"$DEST/<path>\" ./<path>        Delete the trash for good:  bash cleanup-project.sh --purge"
else
  echo "Something is wrong. Restore everything with:  cp -rn \"$DEST\"/. ./   and tell me what the lines above say."
fi
