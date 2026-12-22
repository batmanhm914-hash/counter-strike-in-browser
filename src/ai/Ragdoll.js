import * as THREE from 'three';

/**
 * Physical death for the CS2 agents: when a player dies the body is handed to a small ragdoll instead of playing a clip.
 *
 * 18 particles sit on the main joints (pelvis, chest, neck, head, shoulders / elbows / hands, hips / knees / ankles / toes), tied
 * by bone-length distance links plus a few braces (so the torso stays a torso) and minimum-distance limits (so knees and elbows
 * fold but never invert past a sensible point). Verlet integration with gravity, the particles collide with the map's BVH
 * collider (floor, stairs, walls, crates), friction on contact. The result drives the skeleton every frame: the pelvis follows
 * its frame, every other bone is swung to point at its child's particle (shortest arc, so the pose keeps its natural twist).
 * The body falls from whatever pose it died in, takes the kick of the shot, and goes to sleep when it has come to rest.
 *
 * `bvh` is a three-mesh-bvh MeshBVH over world-space triangles (game.map.collider.geometry.boundsTree).
 */

// key, bone, radius (m)
const PARTS = [
  ['pelvis', 'pelvis', 0.12], ['chest', 'spine_3', 0.13], ['neck', 'neck_0', 0.06], ['head', 'head_0', 0.11],
  ['shL', 'arm_upper_L', 0.07], ['elL', 'arm_lower_L', 0.06], ['haL', 'hand_L', 0.05],
  ['shR', 'arm_upper_R', 0.07], ['elR', 'arm_lower_R', 0.06], ['haR', 'hand_R', 0.05],
  ['hpL', 'leg_upper_L', 0.09], ['knL', 'leg_lower_L', 0.075], ['anL', 'ankle_L', 0.06], ['toL', 'ball_L', 0.04],
  ['hpR', 'leg_upper_R', 0.09], ['knR', 'leg_lower_R', 0.075], ['anR', 'ankle_R', 0.06], ['toR', 'ball_R', 0.04],
];
// rigid bone links, braces, then [a, b, 'min', fraction]: shortest the pair may get (joint folding limit)
const RIGID = [
  ['pelvis', 'chest'], ['chest', 'neck'], ['neck', 'head'],
  ['chest', 'shL'], ['shL', 'elL'], ['elL', 'haL'], ['chest', 'shR'], ['shR', 'elR'], ['elR', 'haR'],
  ['pelvis', 'hpL'], ['hpL', 'knL'], ['knL', 'anL'], ['anL', 'toL'], ['pelvis', 'hpR'], ['hpR', 'knR'], ['knR', 'anR'], ['anR', 'toR'],
  // braces
  ['shL', 'shR'], ['hpL', 'hpR'], ['pelvis', 'shL'], ['pelvis', 'shR'], ['chest', 'hpL'], ['chest', 'hpR'], ['neck', 'shL'], ['neck', 'shR'],
  ['head', 'chest'],
];
const LIMITS = [
  ['hpL', 'anL', 0.58], ['hpR', 'anR', 0.58],      // the knees buckle, but the legs do not fold flat under the body
  ['shL', 'haL', 0.25], ['shR', 'haR', 0.25],      // elbow
  ['head', 'pelvis', 0.80],                        // the neck does not fold the head into the belly
];
// bone -> [child bone that shows where the bone points, particle it must point at]
const AIM = [
  ['spine_0', 'spine_3', 'chest'], ['spine_3', 'neck_0', 'neck'], ['neck_0', 'head_0', 'head'],
  ['arm_upper_L', 'arm_lower_L', 'elL'], ['arm_lower_L', 'hand_L', 'haL'],
  ['arm_upper_R', 'arm_lower_R', 'elR'], ['arm_lower_R', 'hand_R', 'haR'],
  ['leg_upper_L', 'leg_lower_L', 'knL'], ['leg_lower_L', 'ankle_L', 'anL'], ['ankle_L', 'ball_L', 'toL'],
  ['leg_upper_R', 'leg_lower_R', 'knR'], ['leg_lower_R', 'ankle_R', 'anR'], ['ankle_R', 'ball_R', 'toR'],
];

// how much of the shot's kick each particle gets, by the part that was hit (default 0.12 for the particles not listed)
const KICK = {
  head:    { head: 2.0, neck: 1.6, chest: 0.8, shL: 0.5, shR: 0.5, pelvis: 0.25 },
  chest:   { chest: 1.6, neck: 1.0, head: 0.9, shL: 1.1, shR: 1.1, elL: 0.8, elR: 0.8, haL: 0.7, haR: 0.7, pelvis: 0.6 },
  stomach: { pelvis: 1.5, chest: 1.1, shL: 0.5, shR: 0.5, hpL: 0.5, hpR: 0.5, head: 0.5 },
  arm:     { shL: 1.3, shR: 1.3, elL: 1.4, elR: 1.4, haL: 1.4, haR: 1.4, chest: 0.8, head: 0.5 },
  leg:     { pelvis: 0.8, hpL: 1.3, hpR: 1.3, knL: 1.6, knR: 1.6, anL: 1.3, anR: 1.3, toL: 1.2, toR: 1.2, chest: 0.4 },
};
KICK.torso = KICK.chest; KICK.body = KICK.chest; KICK.legs = KICK.leg; KICK.arms = KICK.arm;

const G = -9.81, SUBSTEPS = 3, ITER = 7, DAMP = 0.988, MAX_STEP = 0.10;
const EASE = 0.40;   // seconds over which gravity ramps up: the body starts to give way instead of dropping at once
const _v = new THREE.Vector3(), _n = new THREE.Vector3(), _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _m = new THREE.Matrix4(), _pq = new THREE.Quaternion();
const _hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };

function setWorldQuat(bone, qw) {
  bone.parent.getWorldQuaternion(_pq).invert();
  bone.quaternion.copy(_pq.multiply(qw));
  bone.updateMatrixWorld(true);
}

/** Orientation of the torso from particle positions: x = right->left hip, y = pelvis->chest, z = x cross y. */
function bodyFrame(P, out) {
  _a.copy(P.hpL.cur).sub(P.hpR.cur).normalize();
  _b.copy(P.chest.cur).sub(P.pelvis.cur);
  _b.addScaledVector(_a, -_b.dot(_a)).normalize();
  _c.crossVectors(_a, _b);
  _m.makeBasis(_a, _b, _c);
  return out.setFromRotationMatrix(_m);
}

export class Ragdoll {
  /**
   * model: the agent's root (its bones must be the CS2 names). Returns an inert object (`ok` false) if any bone is missing,
   * so callers can fall back to their old death animation.
   */
  constructor(model, bvh, { dir = null, strength = 1.5, up = 0.4, headshot = false, hitPart = 'chest', forward = null } = {}) {
    this.model = model; this.bvh = bvh; this.ok = false; this.done = false; this.t = 0; this.rest = 0;
    this.bones = {};
    model.traverse((o) => { if (o.isBone) this.bones[o.name] = o; });
    for (const [, bone] of PARTS) if (!this.bones[bone]) return;
    for (const [bone, child] of AIM) if (!this.bones[bone] || !this.bones[child]) return;
    model.updateMatrixWorld(true);

    // snapshot of every bone's local transform: put back when the player is revived
    this.saved = [];
    for (const b of Object.values(this.bones)) this.saved.push([b, b.position.clone(), b.quaternion.clone(), b.scale.clone()]);

    this.P = {};
    for (const [key, bone, r] of PARTS) {
      const p = this.bones[bone].getWorldPosition(new THREE.Vector3());
      this.P[key] = { cur: p.clone(), prev: p.clone(), r, bone: this.bones[bone] };
    }
    // a slightly buckled start so the legs fold instead of toppling like a plank
    if (forward) {
      const f = _v.copy(forward).setY(0).normalize();
      for (const k of ['knL', 'knR']) this.P[k].cur.addScaledVector(f, 0.035);
      for (const k of ['elL', 'elR']) this.P[k].cur.y -= 0.02;
      for (const k of ['knL', 'knR']) this.P[k].prev.copy(this.P[k].cur);
    }
    this.links = [];
    for (const [a, b] of RIGID) this.links.push({ a: this.P[a], b: this.P[b], len: this.P[a].cur.distanceTo(this.P[b].cur), min: false });
    for (const [a, b, f] of LIMITS) this.links.push({ a: this.P[a], b: this.P[b], len: this.P[a].cur.distanceTo(this.P[b].cur) * f, min: true });

    // rest frame / rest world rotations for driving the bones
    this.frame0 = bodyFrame(this.P, new THREE.Quaternion());
    this.pelvisQ0 = this.bones.pelvis.getWorldQuaternion(new THREE.Quaternion());

    // the shot's kick: concentrated at the part that was hit (so the body spins / folds around the impact instead of sliding as a
    // block), the rest follows through the links. A big gun (strength) throws the body: it leaves its feet and comes down further back.
    const d = dir ? _n.copy(dir).setY(0).normalize() : _n.set(0, 0, 0);
    const kick = { ...KICK[headshot ? 'head' : (hitPart || 'chest')] ?? KICK.chest };
    const h = 1 / 60;
    for (const [k, p] of Object.entries(this.P)) {
      const w = kick[k] ?? 0.12;
      _v.set((Math.random() - 0.5) * 0.5, (Math.random() - 0.2) * 0.3 + up * 0.6 * w, (Math.random() - 0.5) * 0.5);
      _v.addScaledVector(d, strength * w);
      p.prev.copy(p.cur).addScaledVector(_v, -h);
    }
    this.P.pelvis.prev.y += 0.5 * h;   // the legs just lost their strength: the hips drop
    this.ok = true;
  }

  /** Advance the simulation by dt and pose the skeleton. Cheap once asleep (nothing runs). */
  update(dt) {
    if (!this.ok || this.done) return;
    dt = Math.min(dt, 1 / 30);
    this.t += dt;
    const h = dt / SUBSTEPS;
    let moved = 0;
    this.g = G * THREE.MathUtils.lerp(0.30, 1, Math.min(1, this.t / EASE));
    for (let s = 0; s < SUBSTEPS; s++) moved = Math.max(moved, this._step(h));
    this._pose();
    // asleep: calm for half a second, or simply old enough
    this.rest = moved < 0.0007 ? this.rest + dt : 0;
    if (this.rest > 0.5 || this.t > 6) this.done = true;
  }

  _step(h) {
    let moved = 0;
    for (const p of Object.values(this.P)) {
      _v.copy(p.cur).sub(p.prev).multiplyScalar(DAMP);
      const L = _v.length(); if (L > MAX_STEP) _v.multiplyScalar(MAX_STEP / L);     // no tunnelling through the floor
      p.prev.copy(p.cur);
      p.cur.add(_v); p.cur.y += this.g * h * h;
      moved = Math.max(moved, p.cur.distanceTo(p.prev));
    }
    for (let i = 0; i < ITER; i++) {
      for (const l of this.links) {
        _a.copy(l.b.cur).sub(l.a.cur); const d = _a.length(); if (d < 1e-6) continue;
        if (l.min && d >= l.len) continue;
        const k = (d - l.len) / d * 0.5;
        l.a.cur.addScaledVector(_a, k); l.b.cur.addScaledVector(_a, -k);
      }
      if (i % 2 === 1 || i === ITER - 1) for (const p of Object.values(this.P)) this._collide(p);
    }
    return moved;
  }

  _collide(p) {
    const hit = this.bvh.closestPointToPoint(p.cur, _hit, 0, p.r);
    if (!hit || hit.distance >= p.r) return;               // (maxThreshold only prunes the search: the distance still has to be checked)
    // face normal, on the side the particle came from, so a particle that slipped behind a thin floor is pushed back out
    const g = this.bvh.geometry, ix = g.index, pos = g.attributes.position, f = hit.faceIndex * 3;
    _a.fromBufferAttribute(pos, ix.getX(f)); _b.fromBufferAttribute(pos, ix.getX(f + 1)); _c.fromBufferAttribute(pos, ix.getX(f + 2));
    _n.crossVectors(_b.sub(_a), _c.sub(_a)).normalize();
    const side = _n.dot(_v.copy(p.prev).sub(hit.point)) >= 0 ? 1 : -1;
    const outside = _n.dot(_v.copy(p.cur).sub(hit.point)) * side >= 0;
    const d = hit.distance;
    let depth;                                              // how far inside "radius + surface" the particle is
    if (outside && d > 1e-4) { _n.copy(p.cur).sub(hit.point).divideScalar(d); depth = p.r - d; }   // edges / corners: away from the closest point
    else { _n.multiplyScalar(side); depth = p.r + (outside ? 0 : d); }
    p.cur.addScaledVector(_n, depth);
    // contact: kill the normal velocity, friction on the rest
    _v.copy(p.cur).sub(p.prev);
    const vn = _v.dot(_n);
    if (vn < 0) _v.addScaledVector(_n, -vn);
    _v.multiplyScalar(0.7);
    p.prev.copy(p.cur).sub(_v);
  }

  /** Drive the bones from the particles. */
  _pose() {
    const P = this.P, B = this.bones;
    // pelvis: position from its particle, orientation from the torso frame
    const pel = B.pelvis;
    pel.parent.updateMatrixWorld(true);
    pel.position.copy(pel.parent.worldToLocal(_v.copy(P.pelvis.cur)));
    _q.copy(bodyFrame(P, _q2)).multiply(_pq.copy(this.frame0).invert()).multiply(this.pelvisQ0);
    setWorldQuat(pel, _q);
    // every other bone: swing (shortest arc) so it points at its child's particle
    for (const [bone, child, key] of AIM) {
      const b = B[bone], c = B[child];
      b.updateMatrixWorld(true);
      b.getWorldPosition(_a); c.getWorldPosition(_b);
      _b.sub(_a).normalize();                                   // where it points now
      _c.copy(P[key].cur).sub(_a).normalize();                  // where it should point
      _q.setFromUnitVectors(_b, _c);
      b.getWorldQuaternion(_q2);
      setWorldQuat(b, _q.multiply(_q2));
    }
  }

  /** Put every bone back where it was when the ragdoll started (revive / new round). */
  restore() {
    for (const [b, p, q, s] of this.saved) { b.position.copy(p); b.quaternion.copy(q); b.scale.copy(s); }
    this.done = true; this.ok = false;
    this.model.updateMatrixWorld(true);
  }
}
