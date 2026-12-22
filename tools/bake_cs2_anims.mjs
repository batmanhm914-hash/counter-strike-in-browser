// Bake Idle / Walk / Run from the Mixamo Soldier.glb onto the CS2 character skeleton (pelvis, spine_0 ... ball_R).
//
//   node tools/bake_cs2_anims.mjs
//
// Output: public/models/characters/cs2-anims.json  (three.js AnimationClip JSON, loaded by BotManager.load()).
//
// Method (world-space delta retarget, independent of each rig's local bone axes):
//   targetWorldRot(t) = sourceWorldRot(t) * inverse(sourceBindWorldRot) * targetBindWorldRot
// Both rigs must face the same way in their bind pose (both face +Z, Y up) -- checked below.
// Textures are stripped before parsing so this runs in plain Node (no DOM needed).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'assets_src/characters/Soldier.glb');
const DST_MODEL = path.join(ROOT, 'public/models/characters/t-phoenix.glb');
const OUT = path.join(ROOT, 'public/models/characters/cs2-anims.json');
const FPS = 30;
const CLIPS = ['Idle', 'Walk', 'Run'];

// CS2 bone -> Mixamo bone. Bones that are not listed (spine_3, twist bones, fingers, jiggle...) just follow their parent.
const MAP = {
  pelvis: 'Hips', spine_0: 'Spine', spine_1: 'Spine1', spine_2: 'Spine2', neck_0: 'Neck', head_0: 'Head',
  clavicle_L: 'LeftShoulder', arm_upper_L: 'LeftArm', arm_lower_L: 'LeftForeArm', hand_L: 'LeftHand',
  clavicle_R: 'RightShoulder', arm_upper_R: 'RightArm', arm_lower_R: 'RightForeArm', hand_R: 'RightHand',
  leg_upper_L: 'LeftUpLeg', leg_lower_L: 'LeftLeg', ankle_L: 'LeftFoot', ball_L: 'LeftToeBase',
  leg_upper_R: 'RightUpLeg', leg_lower_R: 'RightLeg', ankle_R: 'RightFoot', ball_R: 'RightToeBase',
};

function loadGLB(file) {
  const buf = fs.readFileSync(file);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
  delete json.images; delete json.textures; delete json.samplers;
  json.materials = (json.materials || []).map((m) => ({ name: m.name }));
  const jb = Buffer.from(JSON.stringify(json)); const pad = (4 - (jb.length % 4)) % 4;
  const jpad = Buffer.concat([jb, Buffer.alloc(pad, 0x20)]);
  const binStart = 20 + jsonLen; const bin = buf.slice(binStart);
  const out = Buffer.alloc(12 + 8 + jpad.length + bin.length);
  out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jpad.length, 12); out.writeUInt32LE(0x4e4f534a, 16); jpad.copy(out, 20);
  bin.copy(out, 20 + jpad.length);
  const ab = out.buffer.slice(out.byteOffset, out.byteOffset + out.length);
  return new Promise((res, rej) => new GLTFLoader().parse(ab, '', res, rej));
}

const findBone = (root, name) => { let f = null; root.traverse((o) => { if (!f && o.isBone && o.name === name) f = o; }); return f; };

const [src, dst] = await Promise.all([loadGLB(SRC), loadGLB(DST_MODEL)]);
src.scene.updateMatrixWorld(true); dst.scene.updateMatrixWorld(true);

// ---- bind-pose world rotations / positions (node tree at load time == bind pose for both files; verified against the skin below)
const wq = (o) => o.getWorldQuaternion(new THREE.Quaternion());
const wp = (o) => o.getWorldPosition(new THREE.Vector3());

const sBone = {}, tBone = {};
for (const [t, s] of Object.entries(MAP)) {
  tBone[t] = findBone(dst.scene, t); sBone[t] = findBone(src.scene, 'mixamorig' + s) || findBone(src.scene, 'mixamorig:' + s) || findBone(src.scene, s);
  if (!tBone[t] || !sBone[t]) throw new Error(`missing bone: target ${t} / source ${s}`);
}

// Bind pose comes from the skin's inverse bind matrices (authoritative); the node tree of Soldier.glb is NOT in bind pose.
const mainSkin = (g) => { let sk = null; g.scene.traverse((o) => { if (!sk && o.isSkinnedMesh) sk = o; }); return sk; };
const sSkin = mainSkin(src), tSkin = mainSkin(dst);
const bindWorld = (sk, bone) => {
  const i = sk.skeleton.bones.indexOf(bone); if (i < 0) throw new Error('bone not in skin: ' + bone.name);
  // inverse IBM is in the skinned mesh's bind space (Soldier: cm, Z-up under the 'Character' node) -> the mesh world matrix lifts it to world (GLTFLoader binds before matrixWorld exists, so bindMatrix is identity)
  return sk.matrixWorld.clone().multiply(sk.skeleton.boneInverses[i].clone().invert());
};
const decomp = (m) => { const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3(); m.decompose(p, q, sc); return { p, q }; };
const sBind = {}, tBind0 = {};
for (const t of Object.keys(MAP)) { sBind[t] = decomp(bindWorld(sSkin, sBone[t])); tBind0[t] = decomp(bindWorld(tSkin, tBone[t])); }
const facingBind = (B) => B.ball_L.p.clone().sub(B.ankle_L.p).setY(0).normalize().toArray().map((v) => +v.toFixed(2));
console.log('bind-pose facing  source', facingBind(sBind), ' target', facingBind(tBind0));
console.log('bind-pose hip y   source', sBind.pelvis.p.y.toFixed(3), ' target', tBind0.pelvis.p.y.toFixed(3), ' head y', sBind.head_0.p.y.toFixed(3), tBind0.head_0.p.y.toFixed(3));
console.log('bind-pose L hand x source', sBind.hand_L.p.x.toFixed(3), ' target', tBind0.hand_L.p.x.toFixed(3), '(arms out = T-pose, small = A-pose)');
{ // the 'TPose' clip at t=0 should reproduce the skin bind pose, otherwise the delta retarget would carry a constant error
  const tp = src.animations.find((a) => a.name === 'TPose');
  if (tp) {
    const m = new THREE.AnimationMixer(src.scene); m.clipAction(tp).play(); m.setTime(0); src.scene.updateMatrixWorld(true);
    let worst = 0; for (const t of Object.keys(MAP)) worst = Math.max(worst, wq(sBone[t]).angleTo(sBind[t].q) * 180 / Math.PI);
    console.log('TPose clip vs skin bind, worst bone error:', worst.toFixed(2), 'deg');
    m.stopAllAction(); src.scene.traverse((o) => { if (o.isBone) { /* leave to per-clip mixers */ } });
  }
}
// Soldier.glb faces -Z, the CS2 agents face +Z: express every source rotation in the target's frame (180 deg about Y)
const fS = sBind.ball_L.p.clone().sub(sBind.ankle_L.p).setY(0), fT = tBind0.ball_L.p.clone().sub(tBind0.ankle_L.p).setY(0);
if (fS.dot(fT) > 0) throw new Error('rigs already face the same way - drop the 180 deg frame change');
const R = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const sBindQ = {}, tBindQ = {};
for (const t of Object.keys(MAP)) { sBindQ[t] = R.clone().multiply(sBind[t].q); tBindQ[t] = tBind0[t].q; }
const sHip0 = sBind.pelvis.p, tHip0 = tBind0.pelvis.p;
const legS = Math.abs(sBind.pelvis.p.y - sBind.ankle_L.p.y), legT = Math.abs(tBind0.pelvis.p.y - tBind0.ankle_L.p.y);
const posScale = legT / legS;
console.log('leg scale', posScale.toFixed(3));

// all target bones in parent-before-child order (to rebuild local rotations)
const tAll = []; dst.scene.traverse((o) => { if (o.isBone) tAll.push(o); });
const tBind = new Map(tAll.map((b) => [b, { q: b.quaternion.clone(), p: b.position.clone() }]));
const byTargetName = {}; for (const [t, b] of Object.entries(tBone)) byTargetName[b.uuid] = t;

const tracks = {};
const outClips = [];
for (const name of CLIPS) {
  const clip = src.animations.find((a) => a.name === name);
  if (!clip) throw new Error('clip not found: ' + name);
  const mixer = new THREE.AnimationMixer(src.scene); const act = mixer.clipAction(clip); act.play();
  const n = Math.max(2, Math.round(clip.duration * FPS)); const times = [];
  const quat = {}, hipPos = [];
  for (const b of tAll) quat[b.name] = [];
  // horizontal hip drift is removed so the clip stays in place (the bot's own velocity moves the group)
  const hipSamples = [];
  for (let f = 0; f < n; f++) {                                 // n frames, last sample excluded so the loop is seamless
    const tm = (f / n) * clip.duration; times.push(tm);
    mixer.setTime(tm); src.scene.updateMatrixWorld(true);
    // restore target bind pose, then rebuild top-down
    for (const b of tAll) { const d = tBind.get(b); b.quaternion.copy(d.q); b.position.copy(d.p); }
    dst.scene.updateMatrixWorld(true);
    for (const b of tAll) {
      const t = byTargetName[b.uuid];
      if (t) {
        const delta = R.clone().multiply(wq(sBone[t])).multiply(sBindQ[t].clone().invert());       // world-space change from bind
        const wantWorld = delta.multiply(tBindQ[t]);
        const parentWorld = b.parent ? wq(b.parent) : new THREE.Quaternion();
        b.quaternion.copy(parentWorld.invert().multiply(wantWorld));
      }
      b.updateMatrixWorld(true);
      quat[b.name].push(...b.quaternion.toArray());
    }
    const hp = wp(sBone.pelvis).sub(sHip0); hp.x = -hp.x; hp.z = -hp.z; hipSamples.push(hp);   // into the target's frame
  }
  const avgX = hipSamples.reduce((a, v) => a + v.x, 0) / n, avgZ = hipSamples.reduce((a, v) => a + v.z, 0) / n;
  const pelvis = tBone.pelvis; const base = tBind.get(pelvis).p;
  for (const hp of hipSamples) {
    // pelvis' parent (root_motion) has identity rotation / unit scale, so model space == parent space
    hipPos.push(base.x + (hp.x - avgX) * posScale, base.y + hp.y * posScale, base.z + (hp.z - avgZ) * posScale);
  }
  const trs = [new THREE.VectorKeyframeTrack('pelvis.position', times, hipPos)];
  for (const b of tAll) {
    if (!byTargetName[b.uuid]) continue;
    trs.push(new THREE.QuaternionKeyframeTrack(b.name + '.quaternion', times, quat[b.name]));
  }
  const out = new THREE.AnimationClip(name, clip.duration, trs);
  outClips.push(out);
  console.log(name, 'duration', clip.duration.toFixed(3), 's,', n, 'frames,', trs.length, 'tracks; hip y range', Math.min(...hipSamples.map((v) => v.y)).toFixed(3), Math.max(...hipSamples.map((v) => v.y)).toFixed(3));
}
fs.writeFileSync(OUT, JSON.stringify(outClips.map((c) => THREE.AnimationClip.toJSON(c))));
console.log('wrote', OUT, (fs.statSync(OUT).size / 1024).toFixed(0) + ' KB');
