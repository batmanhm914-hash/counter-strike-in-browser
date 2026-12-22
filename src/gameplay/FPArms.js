import * as THREE from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';

/**
 * First-person arms taken from the CS2 agent models (SAS for CT, Phoenix for T): the agent's own sleeves, bare forearms and
 * gloves, with the rest of the body left out. Posed every frame with a two-bone IK so the wrists follow the gun, whatever
 * the gun is doing (bob, sway, kick, reload, bolt cycle), and the fingers are curled around the grips.
 *
 * Agent bone conventions (checked on both GLBs): the bone axis runs along local -X on the right arm and +X on the left;
 * the elbow hinges about local Z; on a hand the fingers point along -X (R) / +X (L), curl toward -Y (R) / +Y (L) (= the palm
 * normal) and the thumb sits on +Z (R) / -Z (L). A positive rotation about local Z curls a finger on both hands.
 */

const ARM_BONE = /^(clavicle|arm_upper|arm_lower|hand|finger|scapula)_/;
const sideOf = (n) => (/_L(_|$)/.test(n) ? 'L' : /_R(_|$)/.test(n) ? 'R' : null);
const D2R = Math.PI / 180;
const FINGERS = ['index', 'middle', 'ring', 'pinky'];

// Shoulder positions in viewmodel-camera space (m): below and slightly behind the eye. Only the part of the arm in front of
// the camera is ever visible.
const SHOULDER = { R: [0.19, -0.28, 0.06], L: [-0.19, -0.28, 0.06] };   // only their midpoint is used (the rig keeps its own shoulder spacing)
// The gun and hands of the viewmodel are drawn ~1.25x life size (the AK is 1.1 m long), so the arms get the same scale: they reach
// the handguard and the hands match the gun.
const RIG_SCALE = 1.25;

/**
 * Per-weapon grips, in GUN space (x right, y up, -z toward the muzzle; metres).
 *   wrist  position of the hand bone (the wrist joint)
 *   F      direction the fingers point (wrist -> knuckles)
 *   N      palm normal (the direction the fingers curl toward; the palm faces this way)
 *   pole   direction the elbow is pushed toward, in camera space
 *   curl   finger flexion in degrees on top of the bind pose: [proximal, middle, distal] per finger; thumb = [base spread, mid, tip]
 * The left hand follows the weapon's animated HandL node (reload), the right hand is rigid with the gun.
 */
export const ARM_POSES = {
  ak47: {
    R: { wrist: [0.040, -0.070, 0.150], F: [0.0, 0.0, -1], N: [-1, 0, 0], pole: [0.55, -1, 0.5],
      curl: { index: [18, 20, 10], middle: [56, 64, 40], ring: [54, 62, 38], pinky: [52, 60, 36], thumb: [0, 18, 14] } },
    L: { wrist: [-0.115, -0.085, -0.235], F: [1, 0, -0.15], N: [0.1, 1, 0], pole: [-0.5, -1, 0.3],
      curl: { index: [26, 32, 18], middle: [26, 32, 18], ring: [24, 30, 16], pinky: [22, 28, 14], thumb: [0, 5, 5] } },
  },
  awp: {
    R: { wrist: [0.040, -0.085, 0.145], F: [0.0, 0.0, -1], N: [-1, 0, 0], pole: [0.55, -1, 0.5],
      curl: { index: [18, 20, 10], middle: [56, 64, 40], ring: [54, 62, 38], pinky: [52, 60, 36], thumb: [0, 18, 14] } },
    L: { wrist: [-0.115, -0.085, -0.300], F: [1, 0, -0.15], N: [0.1, 1, 0], pole: [-0.5, -1, 0.3],
      curl: { index: [26, 32, 18], middle: [26, 32, 18], ring: [24, 30, 16], pinky: [22, 28, 14], thumb: [0, 5, 5] } },
  },
  knife: {
    R: { wrist: [0.0, 0.10, 0.07], F: [0, -1, -0.2], N: [-1, 0, 0], pole: [0.5, -1, 0.5],
      curl: { index: [75, 85, 60], middle: [75, 85, 60], ring: [75, 85, 60], pinky: [75, 85, 60], thumb: [0, 30, 25] } },
  },
};

const _S = new THREE.Vector3(), _W = new THREE.Vector3(), _E = new THREE.Vector3(), _dir = new THREE.Vector3(), _p = new THREE.Vector3();
const _A = new THREE.Vector3(), _Fv = new THREE.Vector3(), _Q = new THREE.Vector3(), _Z = new THREE.Vector3();
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3(), _F = new THREE.Vector3(), _N = new THREE.Vector3();
const _ws = new THREE.Vector3(), _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _pq = new THREE.Quaternion();
const AX = new THREE.Vector3(1, 0, 0), AZ = new THREE.Vector3(0, 0, 1);

function setWorldQuat(bone, qw) {
  bone.parent.getWorldQuaternion(_pq).invert();
  bone.quaternion.copy(_pq.multiply(qw));
  bone.updateMatrixWorld(true);
}
function basisQuat(x, y, z, out) { _m.makeBasis(x, y, z); return out.setFromRotationMatrix(_m); }
function twistX(q) { _q2.copy(q); if (_q2.w < 0) { _q2.x = -_q2.x; _q2.y = -_q2.y; _q2.z = -_q2.z; _q2.w = -_q2.w; } return 2 * Math.atan2(_q2.x, _q2.w); }
const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

/**
 * Two-bone arm IK + finger curl for any CS2 agent skeleton (the first-person rig below and the third-person remote players).
 * `root` is any object holding the agent's bones; measure lengths with the skeleton in its rest pose, world matrices current.
 */
export class ArmSolver {
  constructor(root, { protract = true } = {}) {
    this.protract = protract;
    this.b = {}; this.bind = new Map();
    root.traverse((o) => { if (o.isBone) { this.b[o.name] = o; this.bind.set(o, { q: o.quaternion.clone(), p: o.position.clone() }); } });
    root.updateMatrixWorld(true);
    const wp = (n) => this.b[n].getWorldPosition(new THREE.Vector3());
    this.L1 = wp('arm_upper_R').distanceTo(wp('arm_lower_R'));
    this.L2 = wp('arm_lower_R').distanceTo(wp('hand_R'));
  }

  /**
   * Pose the arms for this frame. G: the gun's matrixWorld (gun space -> scene), cfg: ARM_POSES[weapon] ({R, L}),
   * leftDelta: gun-space matrix carrying the left hand from its home pose (reload animation) or null,
   * poleQuat: orientation of the frame the elbow poles are written in (viewmodel camera = identity; a remote player = its yaw).
   */
  pose(G, cfg, leftDelta = null, poleQuat = null) {
    this._T = this._T || {};
    for (const side of ['R', 'L']) {
      const c = cfg[side]; if (!c) continue;
      const T = this._T[side] || (this._T[side] = { wrist: new THREE.Vector3(), F: new THREE.Vector3(), N: new THREE.Vector3(), pole: new THREE.Vector3(), curl: null });
      T.wrist.fromArray(c.wrist); T.F.fromArray(c.F); T.N.fromArray(c.N);
      if (side === 'L' && leftDelta) { T.wrist.applyMatrix4(leftDelta); T.F.transformDirection(leftDelta); T.N.transformDirection(leftDelta); }
      T.wrist.applyMatrix4(G); T.F.transformDirection(G); T.N.transformDirection(G);
      T.pole.fromArray(c.pole); if (poleQuat) T.pole.applyQuaternion(poleQuat);
      T.curl = c.curl;
      this.solve(side, T);
    }
  }

  /**
   * IK for one arm. T: { wrist, F, N, pole: Vector3 (scene space), curl }. Everything is already in scene space.
   * The wrist is clamped to what the arm can reach.
   */
  solve(side, T) {
    const up = this.b['arm_upper_' + side], lo = this.b['arm_lower_' + side], hd = this.b['hand_' + side];
    const R = side === 'R', L1 = this.L1, L2 = this.L2;
    // shoulder protraction: when the wrist is out of reach the shoulder (clavicle) slides toward it instead of the arm locking straight
    const cl = this.b['clavicle_' + side]; cl.position.copy(this.bind.get(cl).p); cl.updateMatrixWorld(true);
    up.getWorldPosition(_S);
    _W.copy(T.wrist);
    const dmax = (L1 + L2) * 0.97, over = _W.distanceTo(_S) - dmax;
    if (over > 0 && this.protract) {
      _dir.copy(_W).sub(_S).normalize().multiplyScalar(Math.min(over, 0.22));
      cl.parent.getWorldQuaternion(_pq).invert(); cl.parent.getWorldScale(_ws); _dir.applyQuaternion(_pq).divideScalar(_ws.x);
      cl.position.add(_dir); cl.updateMatrixWorld(true);
      up.getWorldPosition(_S);
    }
    if (_W.distanceTo(_S) > dmax) _W.sub(_S).setLength(dmax).add(_S);
    const d = Math.max(_W.distanceTo(_S), 0.12);
    _dir.copy(_W).sub(_S).normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d), h = Math.sqrt(Math.max(L1 * L1 - a * a, 1e-6));
    _p.copy(T.pole); _p.addScaledVector(_dir, -_p.dot(_dir));
    if (_p.lengthSq() < 1e-6) _p.set(0, -1, 0).addScaledVector(_dir, _dir.y);
    _p.normalize();
    _E.copy(_S).addScaledVector(_dir, a).addScaledVector(_p, h);
    _A.copy(_E).sub(_S).normalize(); _Fv.copy(_W).sub(_E).normalize();
    _Q.copy(_Fv).addScaledVector(_A, -_Fv.dot(_A)).normalize();     // the way the forearm turns away from the upper arm = the hinge's bend direction
    _Z.crossVectors(_A, _Q);

    // upper arm: bone axis -> toward the elbow, hinge axis (local Z) = _Z
    if (R) { _x.copy(_A).negate(); _y.copy(_Q).negate(); } else { _x.copy(_A); _y.copy(_Q); }
    setWorldQuat(up, basisQuat(_x, _y, _Z, _q));
    // forearm: same hinge, bone axis -> toward the wrist
    if (R) _x.copy(_Fv).negate(); else _x.copy(_Fv);
    _y.crossVectors(_Z, _x);
    setWorldQuat(lo, basisQuat(_x, _y, _Z, _q));
    // hand: free orientation from the grip frame (F fingers, N palm normal)
    _F.copy(T.F).normalize(); _N.copy(T.N).addScaledVector(_F, -T.N.dot(_F)).normalize();
    _z.crossVectors(_F, _N);
    if (R) { _x.copy(_F).negate(); _y.copy(_N).negate(); } else { _x.copy(_F); _y.copy(_N); }
    setWorldQuat(hd, basisQuat(_x, _y, _z, _q));

    // forearm roll: spread the hand's twist about the forearm axis over the twist bones so the sleeve does not candy-wrap at the wrist
    const phi = wrapPi(twistX(hd.quaternion) - twistX(this.bind.get(hd).q));
    const t1 = this.b[`arm_lower_${side}_TWIST`], t2 = this.b[`arm_lower_${side}_TWIST1`];
    if (t1) t1.quaternion.copy(this.bind.get(t1).q).multiply(_q.setFromAxisAngle(AX, phi / 3));
    if (t2) t2.quaternion.copy(this.bind.get(t2).q).multiply(_q.setFromAxisAngle(AX, phi * 2 / 3));

    // fingers
    const c = T.curl;
    if (c) {
      for (const f of FINGERS) for (let j = 0; j < 3; j++) this._flex(`finger_${f}_${j}_${side}`, c[f]?.[j] ?? 0);
      for (let j = 1; j < 3; j++) this._flex(`finger_thumb_${j}_${side}`, c.thumb?.[j] ?? 0);
    }
    up.updateMatrixWorld(true);
  }

  _flex(name, deg) {
    const b = this.b[name]; if (!b) return;
    b.quaternion.copy(this.bind.get(b).q).multiply(_q.setFromAxisAngle(AZ, deg * D2R));
  }
}

export class FPArms {
  /** template: a loaded agent scene (t-phoenix / ct-sas). Cloned, so the bots' copy is untouched. */
  constructor(template) {
    this.root = SkeletonUtils.clone(template);
    this.root.position.set(0, 0, 0); this.root.quaternion.identity(); this.root.scale.set(1, 1, 1);
    this.group = new THREE.Group(); this.group.add(this.root);
    this.group.rotation.y = Math.PI;                       // agents face +Z; the viewmodel camera looks down -Z
    this.group.scale.setScalar(RIG_SCALE);
    this.group.updateMatrixWorld(true);
    this.solver = new ArmSolver(this.root, { protract: true });
    this.b = this.solver.b;
    this.meshes = { L: [], R: [] };
    const skinned = []; this.root.traverse((o) => { if (o.isSkinnedMesh) skinned.push(o); });
    for (const m of skinned) this._extractArms(m);
    this.root.updateMatrixWorld(true);
    // place the rig so that its shoulders land on SHOULDER (rotation about Y by PI maps x,z -> -x,-z)
    const wp = (n) => this.b[n].getWorldPosition(new THREE.Vector3());
    const mid = wp('arm_upper_R').add(wp('arm_upper_L')).multiplyScalar(0.5);   // world position with the rig at the origin
    const want = new THREE.Vector3(...SHOULDER.R).add(new THREE.Vector3(...SHOULDER.L)).multiplyScalar(0.5);
    this.group.position.copy(want).sub(mid);
    this.group.traverse((o) => { o.frustumCulled = false; });
  }

  get L1() { return this.solver.L1; }
  get L2() { return this.solver.L2; }

  /** Keep only the triangles that are skinned to one arm (clavicle .. fingers) in a new mesh per side; hide the original mesh. */
  _extractArms(mesh) {
    const geo = mesh.geometry, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, bones = mesh.skeleton.bones;
    const nv = geo.attributes.position.count, vs = new Array(nv);
    for (let v = 0; v < nv; v++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) { const w = sw.getComponent(v, k); if (w > bw) { bw = w; best = k; } }
      const name = bones[si.getComponent(v, best)].name;
      vs[v] = ARM_BONE.test(name) ? sideOf(name) : null;
    }
    const idx = geo.index, tris = (idx ? idx.count : nv) / 3, keep = { L: [], R: [] };
    for (let t = 0; t < tris; t++) {
      const a = idx ? idx.getX(t * 3) : t * 3, b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      if (vs[a] && vs[a] === vs[b] && vs[b] === vs[c]) keep[vs[a]].push(a, b, c);
    }
    for (const side of ['L', 'R']) {
      if (!keep[side].length) continue;
      const g = new THREE.BufferGeometry();
      for (const k of Object.keys(geo.attributes)) g.setAttribute(k, geo.attributes[k]);
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(keep[side]), 1));
      const sm = new THREE.SkinnedMesh(g, mesh.material);
      sm.name = `fparm_${side}_${mesh.name}`;
      sm.bind(mesh.skeleton, mesh.bindMatrix);
      sm.position.copy(mesh.position); sm.quaternion.copy(mesh.quaternion); sm.scale.copy(mesh.scale);
      (mesh.parent || this.root).add(sm);
      this.meshes[side].push(sm);
    }
    mesh.visible = false;
  }

  setSideVisible(side, on) { for (const m of this.meshes[side]) m.visible = on; }

  /** Pose both arms for this frame (see ArmSolver.pose). A side without a config entry (knife: no left hand) is hidden. */
  update(G, cfg, leftDelta) {
    this.group.updateMatrixWorld(true);
    for (const side of ['R', 'L']) this.setSideVisible(side, !!cfg[side]);
    this.solver.pose(G, cfg, leftDelta, null);
    this.root.updateMatrixWorld(true);
  }
}
