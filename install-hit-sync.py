from pathlib import Path
import shutil
import sys

files = [
    Path("src/net/RemotePlayers.js"),
    Path("src/net/MultiplayerClient.js"),
    Path("src/gameplay/Combat.js"),
    Path("server.js"),
]

for f in files:
    if not f.exists():
        print("فایل پیدا نشد:", f)
        sys.exit(1)

for f in files:
    backup = f.with_name(f.name + ".before-hit-sync")
    if not backup.exists():
        shutil.copy2(f, backup)

rp = Path("src/net/RemotePlayers.js")
mc = Path("src/net/MultiplayerClient.js")
combat = Path("src/gameplay/Combat.js")

s = rp.read_text()

if "REMOTE_HITBOX_SYNC_V1" not in s:
    old = """    this.onDisconnect = multiplayer.on('disconnected', () => {
      this.clear();
    });"""

    new = """    this.onDisconnect = multiplayer.on('disconnected', () => {
      this.clear();
    });

    this.onPlayerDamaged = multiplayer.on('player_damaged', msg => {
      this.updatePlayerState(msg);
    });

    this.onPlayerDied = multiplayer.on('player_died', msg => {
      this.killPlayer(msg.id);
    });"""

    if old not in s:
        print("ساختار listener در RemotePlayers متفاوت است؛ توقف بدون تغییر.")
        sys.exit(1)

    s = s.replace(old, new, 1)

    old = """    const remote = {
      id: player.id,
      team,
      group,
      model,
      mixer,"""

    new = """    // REMOTE_HITBOX_SYNC_V1
    const remote = {
      id: player.id,
      isRemotePlayer: true,
      team,
      group,
      model,
      mixer,
      alive: player.alive !== false,
      hp: Number.isFinite(player.hp) ? player.hp : 100,
      weapon: player.weapon || 'ak47',
      armor: 0,
      helmet: false,
      forward() {
        return new THREE.Vector3(0, 0, 1).applyQuaternion(group.quaternion);
      },
      raycast(raycaster) {
        if (!this.alive) return null;
        const box = new THREE.Box3().setFromObject(model);
        if (box.isEmpty()) return null;
        const point = new THREE.Vector3();
        if (!raycaster.ray.intersectBox(box, point)) return null;
        const distance = raycaster.ray.origin.distanceTo(point);
        const height = box.max.y - box.min.y;
        if (height <= 0) return null;
        const ratio = (point.y - box.min.y) / height;
        const part = ratio > 0.82 ? 'head'
          : ratio > 0.55 ? 'chest'
          : ratio > 0.40 ? 'stomach'
          : ratio > 0.22 ? 'leg' : 'leg';
        return {
          distance,
          point,
          normal: new THREE.Vector3(0, 1, 0),
          entity: this,
          part,
          surface: 'flesh'
        };
      },
      takeDamage(hit) {
        multiplayer.hitPlayer(this.id, {
          weapon: hit.weapon,
          part: hit.part,
          melee: hit.weapon === 'knife',
          kind: hit.kind
        });
      },"""

    if old not in s:
        print("محل ساخت remote در RemotePlayers پیدا نشد؛ توقف.")
        sys.exit(1)

    s = s.replace(old, new, 1)

    old = """    this.players.set(player.id, remote);"""
    new = """    this.players.set(player.id, remote);
    if (this.game.weapons?.hittables &&
        !this.game.weapons.hittables.includes(remote)) {
      this.game.weapons.hittables.push(remote);
    }"""

    if old not in s:
        print("محل ثبت بازیکن پیدا نشد؛ توقف.")
        sys.exit(1)

    s = s.replace(old, new, 1)

    old = """    this.players.delete(id);
    this.slots.delete(`${remote.team}:${id}`);"""
    new = """    if (this.game.weapons?.hittables) {
      this.game.weapons.hittables =
        this.game.weapons.hittables.filter(item => item !== remote);
    }
    this.players.delete(id);
    this.slots.delete(`${remote.team}:${id}`);"""

    if old not in s:
        print("محل حذف بازیکن پیدا نشد؛ توقف.")
        sys.exit(1)

    s = s.replace(old, new, 1)
    rp.write_text(s)

s = mc.read_text()
if "hitPlayer(targetId" not in s:
    old = """  setReady(ready) {
    return this.send({ type: 'ready', ready: !!ready });
  }"""

    new = """  hitPlayer(targetId, hit = {}) {
    return this.send({
      type: 'player_hit',
      targetId,
      weapon: hit.weapon,
      part: hit.part,
      melee: !!hit.melee,
      kind: hit.kind
    });
  }

  setReady(ready) {
    return this.send({ type: 'ready', ready: !!ready });
  }"""

    if old not in s:
        print("محل افزودن hitPlayer در MultiplayerClient پیدا نشد.")
        sys.exit(1)

    s = s.replace(old, new, 1)
    mc.write_text(s)

s = combat.read_text()
if "REMOTE_PLAYER_HIT_ROUTE_V1" not in s:
    if "import { multiplayer }" not in s:
        s = s.replace(
            "import { BRAND } from '../brand.js';",
            "import { BRAND } from '../brand.js';\nimport { multiplayer } from '../net/MultiplayerClient.js';",
            1
        )

    old = """    const ent = h.entity, part = h.part || 'chest';
    let amount;"""

    new = """    const ent = h.entity, part = h.part || 'chest';

    // REMOTE_PLAYER_HIT_ROUTE_V1
    if (ent.isRemotePlayer) {
      ent.takeDamage({
        weapon: e.weapon,
        part,
        kind: e.kind
      });
      return;
    }

    let amount;"""

    if old not in s:
        print("محل مسیر برخورد در Combat پیدا نشد.")
        sys.exit(1)

    s = s.replace(old, new, 1)
    combat.write_text(s)

print("پچ کلاینت نصب شد.")
