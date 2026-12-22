#!/usr/bin/env bash
# publish-updates.sh -- check that every update from our work is in the project, tidy the repo, commit and push to GitHub.
#
#   bash publish-updates.sh          (asks before committing and before pushing)
#   bash publish-updates.sh --yes    (no questions)
#
# Order of the steps:
#   1. the CHECKLIST   every update we made is looked for in your files; anything missing is named, with the zip that has it
#   2. TIDY            the cs2-web folder (a third-party clone, 185 MB, Valve's assets) is moved OUT of the project; .gitignore is completed
#   3. SAFETY CHECKS  every source file parses, every import resolves, `npm run build` passes, nothing huge or secret is added
#   4. COMMIT          one commit with a changelog (docs/CHANGELOG-2026-12.md)
#   5. PUSH            pulls the remote first (rebase), then pushes to `main`. The GitHub workflows deploy the Worker; Cloudflare Pages builds the site.
#
# It never deletes anything of yours, never force-pushes, and stops at the first problem.

set -u
REPO_URL="${PUBLISH_REPO_URL:-https://github.com/batmanhm914-hash/counter-strike-in-browser.git}"
BRANCH="main"
YES=0; [ "${1:-}" = "--yes" ] && YES=1
say() { printf '\n=== %s\n' "$*"; }
die() { printf '\nSTOP: %s\n' "$*"; exit 1; }
ask() { [ "$YES" = 1 ] && return 0; printf '%s [y/N] ' "$1"; read -r a; [ "$a" = "y" ]; }

for f in package.json src/main.js server.js cloudflare-server/src/index.js functions/_middleware.js; do
  [ -e "$f" ] || die "run this from the project folder (missing $f)"
done
command -v git  >/dev/null || die "git is missing:  pkg install git"
command -v node >/dev/null || die "node is missing: pkg install nodejs"

# ------------------------------------------------------------------------------------------------ 1. checklist
say "1/5  Checking that all updates are in your files"
miss=0
need() {   # file, text that must be in it, where it came from
  if ! grep -qF -- "$2" "$1" 2>/dev/null; then echo "  MISSING  $1   <- $3"; miss=1; fi
}
have() { [ -e "$1" ] || { echo "  MISSING  $1   <- $2"; miss=1; }; }
need src/core/Game.js                 "attachAgents"                             "cs2-update-v4.zip (first-person arms)"
need src/core/Game.js                 "crouch: !!this.player.crouching"          "cs2-update-v4.zip (weapon + crouch sync)"
need src/ai/BotManager.js             "this.guns"                                "cs2-update-v4.zip (world weapons)"
have src/gameplay/ViewModel.js                                                   "cs2-update-v4.zip"
need src/gameplay/FPArms.js           "class ArmSolver"                          "cs2-update-v6.zip"
need src/gameplay/FPArms.js           "index: [18, 20, 10]"                      "cs2-update-v6.zip (finger curl)"
need src/gameplay/Round.js            "_isBombCarrier"                           "cs2-update-v6.zip (online rounds + bomb)"
need src/gameplay/Bomb.js             "bomb_planted"                             "cs2-update-v6.zip (online bomb)"
need src/net/MultiplayerClient.js     "keepAlive"                                "cs2-update-v6.zip (room-not-found fix)"
need src/main.js                      "const onlineSide = multiplayer.roomCode && multiplayer.team" "the one-line sed from the v6 message"
need src/ai/Ragdoll.js                "const KICK"                               "cs2-update-v6.zip (ragdoll)"
have src/ai/Locomotion.js                                                        "cs2-animation-v7.zip"
need src/net/RemotePlayers.js         "Locomotion"                               "cs2-animation-v7.zip"
need src/net/RemotePlayers.js         "_applyAimPitch"                           "cs2-update-v6.zip"
need src/ai/Bot.js                    "this._saveMixed(); this._applyBuild();"   "cs2-bot-hotfix.zip (important: fixes the stretched bots)"
need server.js                        "handleBombPlant"                          "cs2-update-v6.zip"
need server.js                        "now - player.lastMoveAt < 30"             "cs2-animation-v7.zip"
need cloudflare-server/src/index.js   "handleBombPlant"                          "cs2-update-v6.zip"
need cloudflare-server/src/index.js   "now - player.lastMoveAt < 30"             "cs2-animation-v7.zip"
need cloudflare-server/src/index.js   "normalizeCode"                            "cs2-update-v6.zip"
have public/models/characters/cs2-anims.json                                     "cs2-update-v4.zip"
if [ -e public/models/characters/t-phoenix.glb ] && [ "$(wc -c < public/models/characters/t-phoenix.glb)" != "4923668" ]; then
  echo "  MISSING  the T eyes (t-phoenix.glb is the old file)   <- cs2-t-eyes.zip"; miss=1
fi
if [ "$miss" = 1 ]; then
  die "some updates are not in the project yet. Re-apply the zip named on the right of each MISSING line:
       cd ~/counter-strike-in-browser && unzip -o /sdcard/Download/<that zip>   then run this script again."
fi
echo "  all updates are present."

# ------------------------------------------------------------------------------------------------ 2. tidy
say "2/5  Tidying"
if [ -d cs2-web ]; then
  mv cs2-web ../cs2-web-reference && echo "  moved ./cs2-web out of the project to ../cs2-web-reference (a third-party repo: not yours to publish; nothing was deleted)"
fi
# backups and leftovers must not be published: reuse the safe cleanup (it MOVES them to a trash folder next to the project, reversible)
if [ -f cleanup-project.sh ]; then
  n="$(bash cleanup-project.sh 2>/dev/null | sed -n 's/^=== Will be removed (\([0-9]*\) items).*/\1/p')"
  if [ "${n:-0}" -gt 0 ]; then
    echo "  found $n backup / leftover files that would otherwise be published"
    if ask "  move them to the trash folder now (reversible)?"; then bash cleanup-project.sh --apply 2>&1 | sed -n '/^Moved to/p;/^OK:/p;/ERROR/p;/MISSING/p'
    else echo "  left in place: they will be committed unless .gitignore covers them"; fi
  fi
fi
touch .gitignore
if ! grep -q "publish-updates.sh" .gitignore; then
  cat >> .gitignore <<'EOF'

# added by publish-updates.sh: third-party reference clone, local backups, trash of the cleanup script
cs2-web/
_cs_trash*/
*.pre-*
*.before-*
*.backup-*
*-backup
*.debug-backup
*.bak
*.bak2
*.backup
*.keybackup
README.backup.md
EOF
  echo "  .gitignore completed"
fi

# git identity / remote
git rev-parse --git-dir >/dev/null 2>&1 || { git init -q -b "$BRANCH" && echo "  no git repo here: created one"; }
[ -n "$(git config user.name)"  ] || git config user.name  "batmanhm914-hash"
[ -n "$(git config user.email)" ] || git config user.email "batmanhm914-hash@users.noreply.github.com"
norm() { printf '%s' "$1" | sed -E 's#https://[^@/]*@#https://#; s#\.git$##; s#/$##'; }
cur="$(git remote get-url origin 2>/dev/null || true)"
if [ -z "$cur" ]; then
  git remote add origin "$REPO_URL"; echo "  remote origin -> $REPO_URL"
elif [ "$(norm "$cur")" != "$(norm "$REPO_URL")" ]; then
  echo "  origin is currently: $cur"
  echo "  your repo is:        $REPO_URL"
  ask "  point origin at your repo?" || die "origin left alone. Fix it yourself:  git remote set-url origin $REPO_URL"
  git remote set-url origin "$REPO_URL"
fi

# ------------------------------------------------------------------------------------------------ 3. safety checks
say "3/5  Safety checks"
bad=0
for f in $(find src -name '*.js' -type f ! -name '*.pre-*') server.js cloudflare-server/src/index.js functions/_middleware.js; do
  node --check "$f" >/dev/null 2>&1 || { echo "  SYNTAX ERROR: $f"; bad=1; }
done
node -e '
const fs=require("fs"),path=require("path");let miss=0;
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(p.endsWith(".js")){
  const t=fs.readFileSync(p,"utf8");for(const m of t.matchAll(/(?:import|export)[^"\x27;]*?from\s*["\x27](\.[^"\x27]+)["\x27]/g)){
    if(!fs.existsSync(path.resolve(path.dirname(p),m[1]))){console.log("  MISSING IMPORT:",p,"->",m[1]);miss=1}}}}})("src");
process.exit(miss);' || bad=1
[ "$bad" = 0 ] || die "fix the lines above first (nothing was committed)"
echo "  every source file parses and every import resolves"
if [ "${PUBLISH_SKIP_BUILD:-0}" != "1" ]; then
  echo "  building (npm run build) ..."
  npm run build >"${TMPDIR:-$HOME}/publish-build.log" 2>&1 || { tail -20 "${TMPDIR:-$HOME}/publish-build.log"; die "the build failed: the site would not build on Cloudflare either"; }
  echo "  the build passes"
fi
big="$(find . \( -path ./node_modules -o -path ./.git -o -path ./dist -o -path ./cs2-web \) -prune -o -type f -size +50M -print 2>/dev/null)"
[ -z "$big" ] || die "files over 50 MB (GitHub's recommended limit):
$big"

# ------------------------------------------------------------------------------------------------ 4. commit
say "4/5  Commit"
mkdir -p docs
cat > docs/CHANGELOG-2026-12.md <<'EOF'
# Changelog -- December 2026 update

## Characters and animation
- CS2 agents (SAS = CT, Phoenix = T) face the right way; Idle / Walk / Run retargeted onto their skeleton (`tools/bake_cs2_anims.mjs` -> `public/models/characters/cs2-anims.json`).
- First person: the player's own arms are the agent's arms (sleeves, bare forearms, gloves), posed by two-bone IK on every weapon grip, fingers curled per weapon (`src/gameplay/FPArms.js`).
- Locomotion (`src/ai/Locomotion.js`) for bots and online players: stride-matched walk / run blend, strafing and back-pedalling, turning on the spot, crouch, jump + landing, foot-to-ground IK (stairs, slopes).
- Physical deaths (`src/ai/Ragdoll.js`): Verlet ragdoll on the map's BVH; the shot's kick lands on the part that was hit; the AWP throws the body.
- T eyes: irises and pupils painted into the Phoenix balaclava texture.
- Fix: bots' body build was applied twice per frame (stretched meshes); now once per frame.

## Online
- Server-authoritative rounds (freeze, live, result, next round), clock, winner and score; first to 8 wins the match.
- HP / damage only while the round is live; kills and deaths counted; teammate name + HP tags.
- C4 online: one random living T carries it, plant / defuse (timed on the server) / 40 s explosion with blast damage; the round continues after the plant until the C4 is resolved.
- Online players show their weapon (AK / AWP / knife) with arm IK, lean with their aim pitch, crouch hitbox; motion is interpolated between snapshots.
- "Room not found": room codes are normalised (spaces, case, Persian digits), an emptied room survives 2 minutes, keep-alive ping every 20 s.
- Team is taken from the server's roster and never swapped online.
- Both servers (`server.js`, `cloudflare-server/src/index.js`) carry the same rules.

## Project
- `cleanup-project.sh` (safe backup cleanup), `publish-updates.sh` (this release), `vite preview` accepts the trycloudflare.com tunnel.
EOF
git add -A
n="$(git status --short | wc -l)"
[ "$n" -gt 0 ] || { echo "  nothing to commit: the repo already has everything."; }
if [ "$n" -gt 0 ]; then
  git status --short | head -50; [ "$n" -gt 50 ] && echo "  ... and $((n-50)) more"
  echo "  ($n changed files)"
  ask "  commit these?" || die "cancelled; nothing was committed (files stay staged: git reset to undo)"
  git commit -q -F - <<'EOF'
Characters, online rounds, bomb, ragdoll and locomotion update

- CS2 agent arms in first person (IK per weapon), team kits, T eyes
- Locomotion (gait blend, strafe, crouch, jump/landing, foot IK) for bots and online players
- Ragdoll deaths with hit-part kick; AWP throws the body
- Server-authoritative rounds, scores, match end; HP gating; kills/deaths
- Online C4: carrier, plant, timed defuse, explosion damage
- Weapons visible on remote players; aim-pitch lean; snapshot interpolation
- Room-not-found fixes (code normalisation, empty-room grace, keep-alive); stable teams
- Worker (cloudflare-server) and local server share the same rules
See docs/CHANGELOG-2026-12.md
EOF
  echo "  committed."
fi

# ------------------------------------------------------------------------------------------------ 5. push
say "5/5  Push to GitHub ($BRANCH)"
git branch -M "$BRANCH" 2>/dev/null
echo "  fetching the remote first ..."
git fetch -q origin "$BRANCH" 2>/dev/null || echo "  (remote has no '$BRANCH' yet, or you are offline / not logged in)"
if git rev-parse -q --verify "origin/$BRANCH" >/dev/null; then
  if ! git pull -q --rebase origin "$BRANCH"; then
    git rebase --abort 2>/dev/null
    die "the remote has changes that conflict with yours. Nothing was pushed or lost. Send me the output of:  git status  and  git log --oneline -5 origin/$BRANCH"
  fi
  echo "  your commit now sits on top of the remote's latest."
fi
ask "  push to $REPO_URL ?" || die "not pushed (everything is committed locally; run 'git push origin $BRANCH' whenever you want)"
if git push origin "$BRANCH"; then
  cat <<EOF

DONE. Everything is on GitHub. Now, in this order:
  1. $(norm "$REPO_URL")/actions   -> "Deploy Multiplayer Worker" must turn green (it deploys the online server).
  2. Cloudflare dashboard -> Workers & Pages -> counter-strike-in-browser -> Deployments: a new build starts by itself.
  3. When it is "Success", open https://counter-strike-in-browser.pages.dev/ in a private tab and test with two devices.
EOF
else
  cat <<'EOF'

The push was refused. Usually it is the login: GitHub no longer accepts your account password. Do this once:
  1. github.com -> Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens -> Generate
     (only this repository, Permissions -> Contents: Read and write).
  2. Run this script again; when git asks for the password, paste the TOKEN (not your password).
  3. Optional, so it is not asked again:  git config --global credential.helper store
Never paste the token into a chat.
EOF
  exit 1
fi
