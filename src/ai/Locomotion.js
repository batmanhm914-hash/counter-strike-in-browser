import * as THREE from 'three';

/**
 * Full-body locomotion for the CS2 agents (online players and bots), driven by what the character is actually doing:
 * its velocity, facing, stance and contact with the ground -- not by a state machine that picks a clip.
 *
 *  - Gait: Idle / Walk / Run are blended by speed with ONE shared stride phase, and the cycle advances by distance travelled
 *    (the clips' stance-foot speed was measured: Walk 1.63 m/s, Run 4.52 m/s), so feet do not slide at any speed.
 *  - Direction: the upper body always faces the aim; the legs face the direction of travel (orientation warping, clamped to
 *    +-80 deg; going backwards plays the cycle in reverse). Strafing, back-pedalling and diagonals all use the same two clips.
 *  - Turning on the spot: the legs lag the aim up to ~50 deg, then step round to catch up.
 *  - Crouch: the hips drop (0.25 s ramp, like the duck) with the feet kept where the clip puts them -> two-bone leg IK bends the
 *    knees; torso leans forward, stance widens.
 *  - Air: the legs tuck, the more the faster the jump is rising; landing absorbs through the knees (hips dip, decays).
 *  - Ground: each planted foot is raycast onto the level and placed on it (stairs, slopes, crates), the hips follow the lowest foot.
 *  - Lean: forward lean with speed, small lean into acceleration.
 *
 * Call order each frame:   loco.update(dt, input)   (it advances the mixer itself)   then the weapon / arm pose on top.
 * Bone names: the CS2 agent skeleton (pelvis, spine_0..3, leg_upper_X, leg_lower_X, ankle_X, ball_X).
 */

const WALK_SPEED = 1.63, RUN_SPEED = 4.52;          // m/s, measured on the baked clips
const CROUCH_DROP = 0.38;                           // m the hips go down when fully crouched
const MAX_LEG_YAW = 80 * Math.PI / 180;
const TURN_LAG = 50 * Math.PI / 180;                // legs lag the aim by up to this much when standing still
const UP = new THREE.Vector3(0, 1, 0);

const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _d = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _pq = new THREE.Quaternion();
const _ray = new THREE.Ray(), _down = new THREE.Vector3(0, -1, 0);

const sstep = (e0, e1, x) => { const t = THREE.MathUtils.clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const damp = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));

function setWorldQuat(bone, qw) {
  bone.parent.getWorldQuaternion(_pq).invert();
  bone.quaternion.copy(_pq.multiply(qw));
  bone.updateMatrixWorld(true);
}
/** Rotate a bone about a world axis (through its own origin). */
function rotateWorld(bone, axis, angle) {
  if (Math.abs(angle) < 1e-5) return;
  bone.updateMatrixWorld(true);
  bone.getWorldQuaternion(_q2);
  setWorldQuat(bone, _q.setFromAxisAngle(axis, angle).multiply(_q2));
}
/** Swing `bone` (shortest arc, so its roll is kept) until its child sits on the line toward `target`. */
function aim(bone, child, target) {
  bone.updateMatrixWorld(true);
  bone.getWorldPosition(_a); child.getWorldPosition(_b);
  _b.sub(_a); if (_b.lengthSq() < 1e-10) return;
  _b.normalize(); _c.copy(target).sub(_a).normalize();
  bone.getWorldQuaternion(_q2);
  setWorldQuat(bone, _q.setFromUnitVectors(_b, _c).multiply(_q2));
}

export class Locomotion {
  /**
   * model: agent root. actions: { idle, walk, run } AnimationActions of `mixer`. bvh: MeshBVH of the level (or null: no ground IK).
   * Returns with `ok` false (callers keep their old behaviour) if a bone or clip is missing.
   */
  constructor(model, actions, mixer, bvh = null) {
    this.model = model; this.mixer = mixer; this.bvh = bvh; this.ok = false;
    this.A = actions;
    if (!actions?.idle || !actions?.walk || !actions?.run) return;
    this.b = {};
    model.traverse((o) => { if (o.isBone) this.b[o.name] = o; });
    for (const n of ['pelvis', 'spine_0', 'spine_1', 'spine_2', 'leg_upper_L', 'leg_lower_L', 'ankle_L', 'ball_L', 'leg_upper_R', 'leg_lower_R', 'ankle_R', 'ball_R']) if (!this.b[n]) return;
    model.updateMatrixWorld(true);
    const wp = (n) => this.b[n].getWorldPosition(new THREE.Vector3());
    this.legs = ['L', 'R'].map((s) => ({
      up: this.b['leg_upper_' + s], lo: this.b['leg_lower_' + s], an: this.b['ankle_' + s], ball: this.b['ball_' + s],
      L1: wp('leg_upper_' + s).distanceTo(wp('leg_lower_' + s)), L2: wp('leg_lower_' + s).distanceTo(wp('ankle_' + s)),
    }));
    this.walkDur = actions.walk.getClip().duration; this.runDur = actions.run.getClip().duration;
    for (const a of [actions.idle, actions.walk, actions.run]) { a.play(); a.setEffectiveTimeScale(0); a.setEffectiveWeight(0); }
    actions.idle.setEffectiveWeight(1);
    // The mixer only writes a bone when its blended value CHANGED since the last frame, so a layer that modifies bones after the
    // mixer (this one, the aim pitch, ...) would pile up on every frame the clip value stays the same. The bones this layer and
    // the callers touch are therefore put back to the mixer's own pose before each update and re-captured right after it.
    this.touch = ['pelvis', 'spine_0', 'spine_1', 'spine_2', 'spine_3', 'neck_0', 'head_0',
      'leg_upper_L', 'leg_lower_L', 'ankle_L', 'ball_L', 'leg_upper_R', 'leg_lower_R', 'ankle_R', 'ball_R']
      .map((n) => this.b[n]).filter(Boolean).map((bone) => ({ bone, p: bone.position.clone(), q: bone.quaternion.clone() }));
    this.phase = 0; this.speed = 0; this.legYaw = 0; this.bodyYaw = null; this.turning = 0;
    this.crouchT = 0; this.airW = 0; this.landDrop = 0; this.wasAir = false; this.vyPrev = 0; this.lean = 0;
    this.idleT = Math.random() * 2;
    this.ok = true;
  }

  /**
   * input: { vx, vz, vy, yaw, crouch, grounded, groundY }  (world velocity m/s, facing yaw rad (the group's rotation.y),
   * crouch flag (or crouchT 0..1 to drive the amount directly), whether the feet are on the floor, the floor height under the character).
   * beforePose: optional callback run after the mixer and before the layer (e.g. a body-build scale that the IK must see).
   */
  update(dt, input, beforePose = null) {
    if (!this.ok) return;
    dt = Math.min(dt, 0.1);
    const { vx = 0, vz = 0, vy = 0, yaw = 0, crouch = false, grounded = true, groundY = 0 } = input;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);     // forward / right on the floor
    const fwd = vx * fx + vz * fz, side = vx * rx + vz * rz;
    this.speed = damp(this.speed, Math.hypot(vx, vz), 14, dt);
    const s = this.speed;

    // --- landing / take-off bookkeeping
    const air = !grounded;
    if (this.wasAir && !air) this.landDrop = THREE.MathUtils.clamp(0.05 + Math.abs(this.vyPrev) * 0.032, 0.07, 0.24);
    this.wasAir = air; if (air) this.vyPrev = vy;
    this.airW = damp(this.airW, air ? 1 : 0, air ? 16 : 22, dt);
    this.landDrop *= Math.exp(-dt * 7.5);
    this.crouchT = typeof input.crouchT === 'number' ? THREE.MathUtils.clamp(input.crouchT, 0, 1)
      : THREE.MathUtils.clamp(this.crouchT + (crouch ? dt : -dt) / 0.25, 0, 1);
    const crouchE = this.crouchT * this.crouchT * (3 - 2 * this.crouchT);

    // --- direction of travel relative to the facing; backwards plays the cycle in reverse
    let theta = s > 0.25 ? Math.atan2(side, fwd) : 0;                    // 0 = forward, +90 deg = right
    let dir = 1;
    if (Math.abs(theta) > 100 * Math.PI / 180) { dir = -1; theta = theta > 0 ? theta - Math.PI : theta + Math.PI; }
    theta = THREE.MathUtils.clamp(theta, -MAX_LEG_YAW, MAX_LEG_YAW);

    // --- leg yaw: follows the travel direction when moving, lags the aim when standing (and steps round when it lags too far)
    if (this.bodyYaw === null) this.bodyYaw = yaw;
    const moveBlend = sstep(0.3, 1.0, s);
    let turnRate = 0;
    if (s < 0.5) {
      let lag = wrapPi(this.bodyYaw - yaw);
      if (Math.abs(lag) > TURN_LAG || this.turning > 0) {
        this.turning = Math.abs(lag) > 9 * Math.PI / 180 ? 1 : 0;
        const step = THREE.MathUtils.clamp(-lag, -5.5 * dt, 5.5 * dt);   // rad moved this frame toward the aim
        this.bodyYaw += step; turnRate = Math.abs(step) / dt;
        lag = wrapPi(this.bodyYaw - yaw);
      }
      this.idleLag = lag;
    } else { this.turning = 0; this.bodyYaw = yaw + this.legYaw; this.idleLag = this.legYaw; }
    const targetLegYaw = THREE.MathUtils.lerp(wrapPi(this.bodyYaw - yaw), theta, moveBlend);
    this.legYaw = damp(this.legYaw, targetLegYaw, 11, dt);
    if (s >= 0.5) this.bodyYaw = yaw + this.legYaw;

    // --- gait blend, one shared stride phase advanced by distance
    const wRun = sstep(2.5, 3.5, s);
    const wWalkRaw = sstep(0.12, 0.65, s) * (1 - wRun);
    const stepping = Math.max(sstep(0.3, 2.2, turnRate), 0);                                // feet shuffle while turning on the spot
    const wWalk = Math.max(wWalkRaw, stepping * 0.7 * (1 - moveBlend));
    const wIdle = Math.max(0, 1 - wWalk - wRun);
    const strideWalk = WALK_SPEED * this.walkDur, strideRun = RUN_SPEED * this.runDur;      // metres per full cycle
    const stride = THREE.MathUtils.lerp(strideWalk, strideRun, wRun) * (1 - 0.38 * crouchE);       // shorter steps when crouched
    const sEff = Math.max(s, stepping * 1.3);
    this.phase = (this.phase + dir * sEff * dt / stride) % 1; if (this.phase < 0) this.phase += 1;
    this.idleT += dt;
    for (const t of this.touch) { t.bone.position.copy(t.p); t.bone.quaternion.copy(t.q); }     // the mixer's last pose, not our layer on top of it
    const { idle, walk, run } = this.A;
    walk.time = this.phase * this.walkDur; run.time = this.phase * this.runDur; idle.time = this.idleT % idle.getClip().duration;
    idle.setEffectiveWeight(wIdle); walk.setEffectiveWeight(wWalk); run.setEffectiveWeight(wRun);
    this.mixer.update(0);
    for (const t of this.touch) { t.p.copy(t.bone.position); t.q.copy(t.bone.quaternion); }       // capture the pure pose (see constructor)
    if (beforePose) beforePose();
    this.model.updateMatrixWorld(true);

    this._pose(dt, { yaw, crouchE, groundY, air, vy, fwd, side, s, wRun });
  }

  // ------------------------------------------------------------------------------------------------------------ pose layer
  _pose(dt, k) {
    const B = this.b;
    // a) yaw warp: pelvis turns with the legs, the spine counter-twists so the chest keeps facing the aim
    const aLeg = -this.legYaw;                                           // rotation about +Y (see header: +Y rotation by a maps forward to (-sin a, -cos a))
    rotateWorld(B.pelvis, UP, aLeg);
    for (const n of ['spine_0', 'spine_1', 'spine_2']) rotateWorld(B[n], UP, -aLeg / 3);

    // b) lean: forward with speed and crouch, a little into the acceleration; about the player's right axis
    const accel = (k.s - (this._sPrev ?? k.s)) / Math.max(dt, 1e-3); this._sPrev = k.s;
    this.lean = damp(this.lean, THREE.MathUtils.clamp(accel * 0.004, -0.05, 0.07), 6, dt);
    const lean = 0.075 * sstep(0.5, 4.2, k.s) + 0.26 * k.crouchE + this.lean + 0.20 * this.landDrop;   // rad
    _d.set(Math.cos(k.yaw), 0, -Math.sin(k.yaw));
    for (const n of ['spine_0', 'spine_1', 'spine_2']) rotateWorld(B[n], _d, -lean / 3);
    B.pelvis.parent.updateMatrixWorld(true);

    // c) feet as the clip + warp put them: these are the targets the legs must keep. Crouched, the steps are shorter and lower.
    B.pelvis.getWorldPosition(_b);
    const shrink = 1 - 0.38 * k.crouchE, lowerSwing = 1 - 0.40 * k.crouchE;
    const foot = this.legs.map((L) => ({ pos: L.an.getWorldPosition(new THREE.Vector3()), q: L.an.getWorldQuaternion(new THREE.Quaternion()), fwd: new THREE.Vector3() }));
    this.legs.forEach((L, i) => { L.ball.getWorldPosition(_a); foot[i].fwd.copy(_a).sub(foot[i].pos).setY(0); });
    if (k.crouchE > 0.001) foot.forEach((f) => {
      f.pos.x = _b.x + (f.pos.x - _b.x) * shrink; f.pos.z = _b.z + (f.pos.z - _b.z) * shrink;
      f.pos.y = k.groundY + (f.pos.y - k.groundY) * lowerSwing;
    });

    // d) ground under each planted foot (stairs / slopes / crates) -> per-foot offset; planted = close to the floor in the clip
    const base = k.groundY;
    let minD = 0, maxD = 0;
    foot.forEach((f) => {
      const h = f.pos.y - base;
      f.plant = 1 - sstep(0.07, 0.22, h);                                    // 1 on the floor, 0 once the foot is lifted
      f.delta = 0;
      if (this.bvh && !k.air) {
        _ray.origin.set(f.pos.x, base + 0.7, f.pos.z); _ray.direction.copy(_down);
        const hit = this.bvh.raycastFirst(_ray, THREE.DoubleSide);
        if (hit) f.delta = THREE.MathUtils.clamp(hit.point.y - base, -0.4, 0.4);
      }
      minD = Math.min(minD, f.delta * f.plant); maxD = Math.max(maxD, f.delta * f.plant);
    });

    // e) hips: crouch + landing absorb + lowest planted foot (stairs down) - and a little rise for stairs up
    const drop = CROUCH_DROP * k.crouchE + this.landDrop - minD + 0.45 * maxD;
    B.pelvis.getWorldPosition(_a); _a.y -= drop;
    B.pelvis.parent.worldToLocal(_b.copy(_a)); B.pelvis.position.copy(_b);
    B.pelvis.updateMatrixWorld(true);

    // f) air: tuck the legs (more while rising), reach for the floor while falling; crouch widens the stance a touch
    const tuck = this.airW * THREE.MathUtils.clamp(0.20 + 0.10 * (k.vy / 4), 0.07, 0.36);
    const spread = 0.035 * k.crouchE;

    // g) two-bone IK per leg onto the targets
    this.legs.forEach((L, i) => {
      const f = foot[i], sideSign = i === 0 ? 1 : -1;
      _d.copy(f.pos); _d.y += f.delta * f.plant; _d.y += tuck * (i === 0 ? 1 : 0.8);
      // widen the stance sideways when crouched: along the player's right axis, outward
      _b.set(Math.cos(k.yaw), 0, -Math.sin(k.yaw)).multiplyScalar(spread * sideSign * (i === 0 ? -1 : -1));
      _d.add(_b);
      this._solveLeg(L, _d, f.fwd);
      // foot flat as animated (plus half of the floor slope under it)
      setWorldQuat(L.an, f.q);
    });
  }

  _solveLeg(L, target, footFwd) {
    const { up, lo, an } = L;
    up.updateMatrixWorld(true);
    const H = up.getWorldPosition(_a).clone(), Kfk = lo.getWorldPosition(_b).clone(), Afk = an.getWorldPosition(_c).clone();
    const L1 = H.distanceTo(Kfk), L2 = Kfk.distanceTo(Afk);      // measured now: FK keeps the bone lengths, and the model / build scale may have changed since construction
    const to = _d.copy(target).sub(H); let d = to.length();
    const dmax = (L1 + L2) * 0.999, dmin = Math.abs(L1 - L2) + 0.03;
    if (d > dmax) { to.multiplyScalar(dmax / d); d = dmax; } else if (d < dmin) { to.multiplyScalar(dmin / Math.max(d, 1e-6)); d = dmin; }
    const T = H.clone().add(to), dir = to.clone().normalize();
    // the knee bends the way it does in the clip (pole = knee's offset from the hip->ankle line), forward as a fallback
    const line = Afk.clone().sub(H).normalize();
    const pole = Kfk.clone().sub(H); pole.addScaledVector(line, -pole.dot(line));
    pole.addScaledVector(footFwd.clone().normalize(), 0.03);
    pole.addScaledVector(dir, -pole.dot(dir));
    if (pole.lengthSq() < 1e-8) pole.copy(footFwd);
    pole.normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d), h = Math.sqrt(Math.max(L1 * L1 - a * a, 1e-6));
    const K = H.clone().addScaledVector(dir, a).addScaledVector(pole, h);
    aim(up, lo, K);
    aim(lo, an, T);
  }
}
