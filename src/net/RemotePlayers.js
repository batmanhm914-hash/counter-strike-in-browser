import * as THREE from 'three';
import { multiplayer } from './MultiplayerClient.js';
import { buildFor } from '../ai/BotManager.js';
import { RIG } from '../ai/Bot.js';

const MAX_PLAYERS = 12;
const LERP_SPEED = 12;

export class RemotePlayers {
  constructor(game) {
    this.game = game;
    this.players = new Map();
    this.roster = new Map();
    this.slots = new Map();
    this.nextSlot = { T: 0, CT: 0 };

    this.onRoomState = multiplayer.on('room_state', msg => {
      this.syncRoom(msg.players || []);
    });

    this.onPlayerMoved = multiplayer.on('player_moved', msg => {
      this.movePlayer(msg.id, msg.position);
    });

    // REMOTE_STATE_HP_V1
    this.onPlayerState = multiplayer.on('player_state_update', msg => {
      this.updatePlayerState(msg);
    });

    // DEATH_SYNC_V1
    this.onPlayerDied = multiplayer.on('player_died', msg => {
      this.killPlayer(msg.id);
    });

    this.onDisconnect = multiplayer.on('disconnected', () => {
      this.clear();
    });

    this.onPlayerDamaged = multiplayer.on('player_damaged', msg => {
      this.updatePlayerState(msg);
    });
  }

  _slotFor(id, team) {
    const key = `${team}:${id}`;
    if (this.slots.has(key)) return this.slots.get(key);

    const used = new Set(
      [...this.slots.entries()]
        .filter(([k]) => k.startsWith(`${team}:`))
        .map(([, value]) => value)
    );

    for (let i = 0; i < 6; i++) {
      if (!used.has(i)) {
        this.slots.set(key, i);
        return i;
      }
    }

    return -1;
  }

  _create(player) {
    if (!player.position || this.players.has(player.id)) return;
    if (this.players.size >= MAX_PLAYERS - 1) return;

    const team = player.team;
    if (team !== 'T' && team !== 'CT') return;

    const slot = this._slotFor(player.id, team);
    if (slot < 0) return;

    const manager = this.game.bots;
    const variants = Object.keys(manager.templates);
    if (!variants.length) return;

    const variant = variants[slot % variants.length];
    const model = manager._clone(
      variant,
      slot,
      buildFor(slot),
      team === 'CT'
    );

    const group = new THREE.Group();
    group.name = `remote_${player.id}`;
    group.add(model);

    const clips = model.userData.clips || [];
    const mixer = new THREE.AnimationMixer(model);

    const idlePattern = RIG.clips.idle;
    const walkPattern = RIG.clips.walk;
    const runPattern = RIG.clips.run;

    const findClip = patterns =>
      patterns.map(p => clips.find(c => p.test(c.name))).find(Boolean);

    const idleClip = findClip(idlePattern);
    const walkClip = findClip(walkPattern);
    const runClip = findClip(runPattern);
    const deathClip = findClip(RIG.clips.death || []);

    const idle = idleClip ? mixer.clipAction(idleClip) : null;
    const walk = walkClip ? mixer.clipAction(walkClip) : null;
    const run = runClip ? mixer.clipAction(runClip) : null;
    const death = deathClip ? mixer.clipAction(deathClip) : null;

    if (death) {
      death.setLoop(THREE.LoopOnce, 1);
      death.clampWhenFinished = true;
    }

    if (idle) idle.play();

    this.game.scene.add(group);

    // REMOTE_HITBOX_SYNC_V1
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
      },
      idle,
      walk,
      run,
      death,
      alive: player.alive !== false,
      hp: player.hp ?? 100,
      target: new THREE.Vector3(
        player.position.x,
        player.position.y,
        player.position.z
      ),
      yaw: player.position.yaw || 0,
      pitch: player.position.pitch || 0,
      moving: false,
      deathFallT: null,
      deathFallStartY: 0,
      deathFallDirection: 1,
      hp: player.hp ?? 100,
      alive: player.alive ?? true,
      weapon: player.weapon ?? 'ak47'
    };

    group.position.copy(remote.target);
    group.rotation.y = remote.yaw;

    this.players.set(player.id, remote);
    if (this.game.weapons?.hittables &&
        !this.game.weapons.hittables.includes(remote)) {
      this.game.weapons.hittables.push(remote);
    }
  }

  syncRoom(list) {
    const present = new Set();
    this.roster.clear();

    for (const player of list) {
      if (!player?.id || player.id === multiplayer.playerId) continue;
      present.add(player.id);
      this.roster.set(player.id, player);

      const existing = this.players.get(player.id);

      if (existing && existing.team !== player.team) {
        this._remove(player.id);
      }

      if (!this.players.has(player.id)) this._create(player);
      else if (player.position) this.movePlayer(player.id, player.position);
    }

    for (const id of this.players.keys()) {
      if (!present.has(id)) this._remove(id);
    }
  }

  // REMOTE_STATE_HP_V1
  updatePlayerState(msg) {
    if (!msg?.id) return;

    const player = this.roster.get(msg.id);
    if (!player) return;

    player.hp = msg.hp;
    player.alive = msg.alive;
    player.weapon = msg.weapon;

    const remote = this.players.get(msg.id);
    if (remote) {
      remote.hp = msg.hp;
      remote.alive = msg.alive;
      remote.weapon = msg.weapon;

      // REMOTE_DEATH_ANIMATION_FIX_V1
      if (msg.alive === true) {
        remote.deathPlayed = false;
        if (remote.death) remote.death.stop();
      }
    }
  }

  // DEATH_SYNC_V1
  killPlayer(id) {
    const remote = this.players.get(id);
    const player = this.roster.get(id);

    if (player) {
      player.alive = false;
      player.hp = 0;
    }

    // REMOTE_DEATH_ANIMATION_FIX_V1
    if (!remote || remote.deathPlayed) return;

    remote.deathPlayed = true;
    remote.alive = false;
    remote.hp = 0;
    remote.moving = false;

    remote.deathFallT = 0;
    remote.deathFallStartY = remote.group.position.y;
    remote.deathFallDirection =
      [...String(id)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 2
        ? 1 : -1;

    for (const action of [remote.idle, remote.walk, remote.run]) {
      if (action) action.stop();
    }

    if (remote.death) {
      remote.death.reset().fadeIn(0.15).play();
    }
  }

  movePlayer(id, position) {
    if (!position || id === multiplayer.playerId) return;

    let remote = this.players.get(id);

    if (!remote) {
      const player = this.roster.get(id);
      if (!player) return;
      player.position = position;
      this._create(player);
      return;
    }

    remote.target.set(position.x, position.y, position.z);
    remote.yaw = Number.isFinite(position.yaw) ? position.yaw : remote.yaw;
    remote.pitch = Number.isFinite(position.pitch) ? position.pitch : 0;
  }

  update(dt) {
    for (const remote of this.players.values()) {
      if (remote.alive === false) {
        if (remote.death) {
          remote.mixer.update(dt);
        } else if (remote.deathFallT !== null) {
          remote.deathFallT += dt;
          const t = Math.min(1, remote.deathFallT / 0.7);
          const eased = t * t * (3 - 2 * t);

          remote.group.rotation.z =
            remote.deathFallDirection * 1.25 * eased;
          remote.group.position.y =
            remote.deathFallStartY - 0.55 * eased;
        }
        continue;
      }

      const alpha = 1 - Math.exp(-LERP_SPEED * dt);
      remote.group.position.lerp(remote.target, alpha);

      let angle = remote.group.rotation.y;
      let delta = THREE.MathUtils.euclideanModulo(
        remote.yaw - angle + Math.PI,
        Math.PI * 2
      ) - Math.PI;

      remote.group.rotation.y += delta * alpha;

      const distance = remote.group.position.distanceTo(remote.target);
      const moving = distance > 0.08;

      if (moving !== remote.moving) {
        remote.moving = moving;
        const action = moving ? (remote.run || remote.walk) : remote.idle;

        if (action) {
          for (const other of [remote.idle, remote.walk, remote.run]) {
            if (other && other !== action) other.fadeOut(0.15);
          }
          action.reset().fadeIn(0.15).play();
        }
      }

      remote.mixer.update(dt);
    }
  }

  _remove(id) {
    const remote = this.players.get(id);
    if (!remote) return;

    remote.mixer.stopAllAction();
    remote.mixer.uncacheRoot(remote.model);

    remote.model.traverse(object => {
      if (object.isSkinnedMesh && object.skeleton) {
        object.skeleton.dispose();
      }
    });

    this.game.scene.remove(remote.group);
    remote.group.clear();

    if (this.game.weapons?.hittables) {
      this.game.weapons.hittables =
        this.game.weapons.hittables.filter(item => item !== remote);
    }
    this.players.delete(id);
    this.slots.delete(`${remote.team}:${id}`);
  }

  clear() {
    for (const id of [...this.players.keys()]) {
      this._remove(id);
    }
    this.slots.clear();
    this.roster.clear();
    this.nextSlot = { T: 0, CT: 0 };
  }

  dispose() {
    this.clear();
    this.onRoomState?.();
    this.onPlayerMoved?.();
    this.onPlayerState?.();
    this.onDisconnect?.();
  }
}
