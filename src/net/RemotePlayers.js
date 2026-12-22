import * as THREE from 'three';
import { multiplayer } from './MultiplayerClient.js';
import { buildFor } from '../ai/BotManager.js';
import { RIG } from '../ai/Bot.js';
import { ArmSolver, ARM_POSES } from '../gameplay/FPArms.js';
import { Ragdoll } from '../ai/Ragdoll.js';
import { Locomotion } from '../ai/Locomotion.js';

const MAX_PLAYERS = 12;
const LERP_SPEED = 12;
// Snapshot interpolation: remote players are drawn INTERP_DELAY behind real time between the two snapshots that bracket it
// (the server relays ~20 Hz), so their motion is smooth and their velocity (which drives the gait) is real, not a lerp artefact.
const INTERP_DELAY = 0.11;     // s
const EXTRAPOLATE_MAX = 0.12;  // s of dead reckoning when a packet is late
const TELEPORT_DIST = 6;       // m: a bigger jump is a respawn, not movement
const _ray = new THREE.Ray(), _dn = new THREE.Vector3(0, -1, 0);

// Third-person weapon carry. The first-person grips (FPArms.ARM_POSES) are authored for a gun at scale 1 with hands scaled 1.25x;
// a gun at 0.8 with normal-size hands has exactly the same proportions, so the same grips apply.
const GUN_SCALE = 0.8;
// shoulder pivot the gun swings about when the player looks up / down, and where the grip sits relative to it (group space, m)
const CARRY = {
  ak47:  { pivot: [0.17, 1.33, 0.04], offset: [0, 0.02, -0.30], pitch: 1.0 },
  awp:   { pivot: [0.17, 1.33, 0.04], offset: [0, 0.02, -0.32], pitch: 1.0 },
  knife: { pivot: [0.22, 1.05, -0.02], offset: [0, 0, -0.14], pitch: 0.35 },
};
const wrapAngle = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const _s0 = {}, _s1 = {};
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _q3 = new THREE.Quaternion(), _q4 = new THREE.Quaternion(), _ax = new THREE.Vector3();
// how the aim pitch is shared along the spine (bone, share); the rest of the pitch lives in the gun and the IK'd arms
const AIM_SHARE = [['spine_0', 0.14], ['spine_1', 0.16], ['spine_2', 0.16], ['spine_3', 0.14], ['neck_0', 0.10], ['head_0', 0.14]];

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
      this.killPlayer(msg.id, msg);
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

    if (RIG.faceZ > 0) model.rotation.y = Math.PI;   // CS2 agent GLBs face +Z; the group yaw frame is -Z forward (same as Bot.js)

    const group = new THREE.Group();
    group.name = `remote_${player.id}`;
    group.add(model);

    // the weapon in the hands: a gun pivot at the right shoulder (turns with the player's aim pitch), arms IK'd onto its grips
    const gunPivot = new THREE.Group(); gunPivot.name = 'gun_pivot'; group.add(gunPivot);
    group.updateMatrixWorld(true);
    let arms = null;
    try { arms = new ArmSolver(model, { protract: true }); } catch (err) { console.warn('[RemotePlayers] arm IK unavailable', err); }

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
      gunPivot,
      guns: {},
      gun: null,
      arms,
      pitchS: 0,
      snaps: [],
      loco: null,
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
        if (this.loco) box.max.y -= 0.4 * this.loco.crouchT;           // a crouching player is a lower target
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
      ragdoll: null,
      deathFallStartY: 0,
      deathFallDirection: 1,
      hp: player.hp ?? 100,
      alive: player.alive ?? true,
      weapon: player.weapon ?? 'ak47'
    };

    group.position.copy(remote.target);
    group.rotation.y = remote.yaw;

    this.players.set(player.id, remote);
    remote.snaps.push({ t: performance.now() / 1000, x: player.position.x, y: player.position.y, z: player.position.z, yaw: player.position.yaw || 0, pitch: player.position.pitch || 0 });
    try {
      const bvh = this.game.map?.collider?.geometry?.boundsTree || null;
      const loco = new Locomotion(model, { idle, walk, run }, mixer, bvh);
      if (loco.ok) remote.loco = loco;
    } catch (err) { console.warn('[RemotePlayers] locomotion unavailable', err); }
    this._setWeapon(remote, remote.weapon);
    if (team === (multiplayer.team || '').toUpperCase()) this._makeNameplate(remote, player.name || 'Player');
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
      if (msg.alive === true && (remote.deathPlayed || remote.deathFallT !== null)) {
        remote.deathPlayed = false;
        if (remote.death) remote.death.stop();
        // back on his feet for the new round: undo the procedural fall and start the idle clip again
        if (remote.ragdoll) { remote.ragdoll.restore(); remote.ragdoll = null; remote.gunPivot.visible = true; }
        remote.deathFallT = null; remote.group.rotation.z = 0; remote.group.position.copy(remote.target);
        remote.moving = false; if (remote.idle) { remote.idle.reset().play(); }
      }
    }
  }

  // DEATH_SYNC_V1
  killPlayer(id, msg = null) {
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

    // physical death: the body drops from the pose it died in (the clips are simply no longer updated, so the bones keep that pose)
    const bvh = this.game.map?.collider?.geometry?.boundsTree;
    if (bvh && !remote.death) {
      let dir = null;
      const killer = msg?.attackerId === multiplayer.playerId ? this.game.player?.position : this.players.get(msg?.attackerId)?.group.position;
      if (killer) dir = new THREE.Vector3().subVectors(remote.group.position, killer).setY(0);
      remote.group.updateMatrixWorld(true);
      const rd = new Ragdoll(remote.model, bvh, {
        dir: dir && dir.lengthSq() > 1e-6 ? dir : null,
        strength: msg?.weapon === 'awp' ? 2.8 : 1.6, up: msg?.weapon === 'awp' ? 0.25 : 0.35,
        headshot: msg?.part === 'head', hitPart: msg?.part || 'chest',
        forward: new THREE.Vector3(0, 0, -1).applyQuaternion(remote.group.quaternion),
      });
      if (rd.ok) { remote.ragdoll = rd; remote.deathFallT = null; remote.gunPivot.visible = false; return; }
    }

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
    remote.snaps.push({ t: performance.now() / 1000, x: position.x, y: position.y, z: position.z, yaw: Number.isFinite(position.yaw) ? position.yaw : remote.yaw, pitch: Number.isFinite(position.pitch) ? position.pitch : 0 });
    if (remote.snaps.length > 24) remote.snaps.shift();
    remote.yaw = Number.isFinite(position.yaw) ? position.yaw : remote.yaw;
    remote.pitch = Number.isFinite(position.pitch) ? position.pitch : 0;
    remote.crouch = position.crouch === true;
    if (position.weapon && position.weapon !== remote.weapon) { remote.weapon = position.weapon; this._setWeapon(remote, position.weapon); }
  }

  /** Show the weapon the player carries (cached per weapon; the knife has no left hand, the rifles take both). */
  _setWeapon(remote, id) {
    const mgr = this.game.bots, src = mgr?.guns?.[id] || mgr?.guns?.ak47 || mgr?.rifle;
    if (!src) return;
    const key = mgr.guns?.[id] ? id : 'ak47';
    if (!remote.guns[key]) {
      const g = src.clone(true); g.scale.setScalar(GUN_SCALE);
      g.traverse((o) => { if (o.isMesh) o.castShadow = true; });
      remote.gunPivot.add(g); remote.guns[key] = g;
    }
    for (const [k, g] of Object.entries(remote.guns)) g.visible = k === key;
    remote.gun = remote.guns[key]; remote.gunKey = key;
    remote.gun.position.fromArray((CARRY[key] || CARRY.ak47).offset);
  }

  /**
   * The torso follows where the player looks: looking up leans the spine back and tilts neck + head, looking down leans it forward
   * (about the player's own right axis). Done after the mixer and before the arms, so the shoulders carry the arms with them.
   * spine_3 has no clip track, so it is reset to its bind pose first (the others are rewritten by the mixer every frame).
   */
  _applyAimPitch(remote) {
    const arms = remote.arms; if (!arms) return;
    const pitch = remote.pitchS * 0.85;
    remote.group.updateMatrixWorld(true);
    remote.group.getWorldQuaternion(_q);
    const axis = _ax.set(1, 0, 0).applyQuaternion(_q);                 // the player's right
    const s3 = arms.b.spine_3; if (s3) s3.quaternion.copy(arms.bind.get(s3).q);
    for (const [name, share] of AIM_SHARE) {
      const bone = arms.b[name]; if (!bone) continue;
      bone.updateMatrixWorld(true);
      bone.getWorldQuaternion(_q2);
      _q3.setFromAxisAngle(axis, pitch * share).multiply(_q2);
      bone.parent.getWorldQuaternion(_q4).invert();
      bone.quaternion.copy(_q4.multiply(_q3));
      bone.updateMatrixWorld(true);
    }
  }

  /** Gun at the shoulder following the aim pitch, then both arms IK'd onto its grips (after the mixer: it overrides the clip's arms). */
  _poseWeapon(remote) {
    const key = remote.gunKey || 'ak47', carry = CARRY[key] || CARRY.ak47;
    remote.pitchS += (THREE.MathUtils.clamp(remote.pitch, -1.2, 1.2) - remote.pitchS) * 0.35;
    this._applyAimPitch(remote);
    remote.gunPivot.position.fromArray(carry.pivot);
    remote.gunPivot.rotation.set(remote.pitchS * carry.pitch, 0, 0);
    remote.group.updateMatrixWorld(true);
    if (!remote.arms || !remote.gun) return;
    remote.gun.updateMatrixWorld(true);
    remote.group.getWorldQuaternion(_q);
    remote.arms.pose(remote.gun.matrixWorld, ARM_POSES[key] || ARM_POSES.ak47, null, _q);
  }

  /** Teammates get a name + health bar above the head (like CS2's teammate tags, shown through walls). */
  _makeNameplate(remote, name) {
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 64;
    const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, toneMapped: false }));
    sprite.scale.set(0.9, 0.225, 1); sprite.position.set(0, 2.2, 0); sprite.renderOrder = 10;
    remote.group.add(sprite);
    remote.plate = { canvas, tex, sprite, name, drawnHp: -1 };
  }

  _drawNameplate(remote) {
    const pl = remote.plate; if (!pl) return;
    const hp = Math.max(0, Math.round(remote.hp ?? 100));
    if (pl.drawnHp === hp) return;
    pl.drawnHp = hp;
    const c = pl.canvas.getContext('2d'); c.clearRect(0, 0, 256, 64);
    c.font = 'bold 26px sans-serif'; c.textAlign = 'center'; c.fillStyle = '#fff'; c.strokeStyle = 'rgba(0,0,0,.8)'; c.lineWidth = 4;
    c.strokeText(pl.name, 128, 26); c.fillText(pl.name, 128, 26);
    c.fillStyle = 'rgba(0,0,0,.65)'; c.fillRect(48, 38, 160, 12);
    c.fillStyle = hp > 50 ? '#5ad25a' : hp > 25 ? '#e6c83c' : '#e64b3c'; c.fillRect(49, 39, 158 * hp / 100, 10);
    pl.tex.needsUpdate = true;
  }

  update(dt) {
    for (const remote of this.players.values()) {
      if (remote.plate) remote.plate.sprite.visible = remote.alive !== false;
      if (remote.alive === false) {
        if (remote.ragdoll) {
          remote.ragdoll.update(dt);
        } else if (remote.death) {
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

      if (remote.loco) {
        // smooth, delayed, bracketed motion + the real velocity of it
        const now = performance.now() / 1000 - INTERP_DELAY;
        const cur = this._sample(remote, now, _s0), past = this._sample(remote, now - 0.08, _s1);
        if (cur && past) {
          remote.group.position.set(cur.x, cur.y, cur.z);
          remote.group.rotation.y = cur.yaw;
          remote.pitch = cur.pitch;
          const jump = Math.hypot(cur.x - past.x, cur.z - past.z) > TELEPORT_DIST;
          const vx = jump ? 0 : (cur.x - past.x) / 0.08, vz = jump ? 0 : (cur.z - past.z) / 0.08, vy = jump ? 0 : (cur.y - past.y) / 0.08;
          const floor = this._floorY(cur.x, cur.y, cur.z);
          const groundY = floor ?? cur.y;
          remote.loco.update(dt, { vx, vz, vy, yaw: cur.yaw, crouch: remote.crouch === true, grounded: cur.y - groundY < 0.13, groundY });
        }
        this._poseWeapon(remote);
        this._drawNameplate(remote);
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
      this._poseWeapon(remote);
      this._drawNameplate(remote);
    }
  }

  /** Position / yaw / pitch of a remote player at time `t` (s, performance clock) from its snapshot buffer. */
  _sample(remote, t, out) {
    const S = remote.snaps, n = S.length;
    if (!n) return null;
    let a = S[0], b = S[0];
    if (t >= S[n - 1].t) {                                       // newer than the last packet: dead reckoning, briefly
      a = S[Math.max(0, n - 2)]; b = S[n - 1];
      const span = Math.max(b.t - a.t, 1e-3), over = Math.min(t - b.t, EXTRAPOLATE_MAX);
      const k = b.t === a.t || Math.hypot(b.x - a.x, b.z - a.z) > TELEPORT_DIST ? 0 : over / span;
      out.x = b.x + (b.x - a.x) * k; out.y = b.y + (b.y - a.y) * k; out.z = b.z + (b.z - a.z) * k;
      out.yaw = b.yaw; out.pitch = b.pitch; return out;
    }
    if (t <= S[0].t) { out.x = S[0].x; out.y = S[0].y; out.z = S[0].z; out.yaw = S[0].yaw; out.pitch = S[0].pitch; return out; }
    for (let i = n - 1; i > 0; i--) if (S[i - 1].t <= t) { a = S[i - 1]; b = S[i]; break; }
    const k = (t - a.t) / Math.max(b.t - a.t, 1e-6);
    if (Math.hypot(b.x - a.x, b.z - a.z) > TELEPORT_DIST) { const c = k < 0.5 ? a : b; out.x = c.x; out.y = c.y; out.z = c.z; }
    else { out.x = a.x + (b.x - a.x) * k; out.y = a.y + (b.y - a.y) * k; out.z = a.z + (b.z - a.z) * k; }
    out.yaw = a.yaw + wrapAngle(b.yaw - a.yaw) * k; out.pitch = a.pitch + (b.pitch - a.pitch) * k;
    return out;
  }

  /** Floor height under a point (null without a level collider). */
  _floorY(x, y, z) {
    const bvh = this.game.map?.collider?.geometry?.boundsTree; if (!bvh) return null;
    _ray.origin.set(x, y + 0.6, z); _ray.direction.copy(_dn);
    const hit = bvh.raycastFirst(_ray, THREE.DoubleSide);
    return hit ? hit.point.y : null;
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

    if (remote.plate) { remote.plate.tex.dispose(); remote.plate.sprite.material.dispose(); }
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
