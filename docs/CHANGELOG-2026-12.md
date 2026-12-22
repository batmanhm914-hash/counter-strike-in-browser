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
