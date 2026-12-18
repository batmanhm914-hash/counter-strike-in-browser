#!/usr/bin/env python3
"""
Conservative AK-47 first-person forearm adjustment for counter-strike-in-browser.
- Backs up public/models/ak47.glb before writing.
- Widens only ArmR and ArmL slightly across local X/Z, preserving their length on Y.
- Updates POSITION bounds and transforms NORMAL vectors correctly.
- Handles shared accessors safely (each accessor is edited once).
- Does not alter hand meshes, materials, animations, or node transforms.
Run from the project root: python ak47_hand_fix.py
"""
import json
import math
import os
import shutil
import struct
import sys
import time

SRC = os.path.join("public", "models", "ak47.glb")
FACTOR_X = 1.08
FACTOR_Z = 1.08
TARGET_NODES = {"ArmR", "ArmL"}

def fail(msg):
    raise SystemExit("ERROR: " + msg)

if not os.path.isfile(SRC):
    fail(f"Model not found: {SRC}")

with open(SRC, "rb") as f:
    raw = f.read()

if len(raw) < 20:
    fail("GLB file is too small.")
magic, version, declared_length = struct.unpack_from("<III", raw, 0)
if magic != 0x46546C67 or version != 2 or declared_length != len(raw):
    fail("Invalid or unsupported GLB 2.0 file.")

chunks = []
offset = 12
gltf = None
bin_index = None
while offset < len(raw):
    if offset + 8 > len(raw):
        fail("Broken GLB chunk header.")
    size, kind = struct.unpack_from("<II", raw, offset)
    start, end = offset + 8, offset + 8 + size
    if end > len(raw):
        fail("Broken GLB chunk size.")
    payload = raw[start:end]
    chunks.append([kind, payload])
    if kind == 0x4E4F534A:
        gltf = json.loads(payload.decode("utf-8").rstrip("\x00 "))
    elif kind == 0x004E4942:
        bin_index = len(chunks) - 1
    offset = end

if gltf is None or bin_index is None:
    fail("GLB must contain JSON and BIN chunks.")

blob = bytearray(chunks[bin_index][1])
nodes = {n.get("name"): n for n in gltf.get("nodes", []) if n.get("name")}
if not TARGET_NODES.issubset(nodes):
    fail("Could not find both ArmR and ArmL nodes.")

# Collect unique POSITION and NORMAL accessors for the two arm meshes.
position_accessors = set()
normal_accessors = set()
for node_name in sorted(TARGET_NODES):
    node = nodes[node_name]
    if "mesh" not in node:
        fail(node_name + " has no mesh.")
    mesh = gltf["meshes"][node["mesh"]]
    for primitive in mesh.get("primitives", []):
        attrs = primitive.get("attributes", {})
        if "POSITION" not in attrs:
            fail(node_name + " has a primitive without POSITION.")
        position_accessors.add(attrs["POSITION"])
        if "NORMAL" in attrs:
            normal_accessors.add(attrs["NORMAL"])

if len(position_accessors) != 2:
    fail("Expected two distinct arm POSITION accessors; refusing ambiguous geometry.")

def accessor_layout(accessor_index, expected_type):
    acc = gltf["accessors"][accessor_index]
    if acc.get("componentType") != 5126 or acc.get("type") != expected_type:
        fail(f"Accessor {accessor_index} is not float {expected_type}.")
    if "bufferView" not in acc:
        fail("Sparse or bufferless accessors are not supported.")
    bv = gltf["bufferViews"][acc["bufferView"]]
    if bv.get("buffer", 0) != 0:
        fail("Unexpected nonzero buffer index.")
    components = 3
    stride = bv.get("byteStride", components * 4)
    if stride < components * 4 or stride % 4:
        fail("Unsupported accessor byte stride.")
    base = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    count = acc["count"]
    if base < 0 or (count and base + (count - 1) * stride + 12 > len(blob)):
        fail("Accessor points outside the binary data.")
    return acc, base, stride, count

# Transform each POSITION accessor once. X/Z are cross-section axes in this model;
# Y is the forearm length axis and remains unchanged.
for ai in position_accessors:
    acc, base, stride, count = accessor_layout(ai, "VEC3")
    pts = [struct.unpack_from("<3f", blob, base + i * stride) for i in range(count)]
    if count < 8:
        fail("Arm mesh has too few vertices.")
    cx = sum(p[0] for p in pts) / count
    cz = sum(p[2] for p in pts) / count
    for i, (x, y, z) in enumerate(pts):
        nx = cx + (x - cx) * FACTOR_X
        nz = cz + (z - cz) * FACTOR_Z
        struct.pack_into("<3f", blob, base + i * stride, nx, y, nz)
    new_pts = [struct.unpack_from("<3f", blob, base + i * stride) for i in range(count)]
    acc["min"] = [min(p[j] for p in new_pts) for j in range(3)]
    acc["max"] = [max(p[j] for p in new_pts) for j in range(3)]

# Correct normals for the inverse-transpose of the X/Z scale, then normalize.
for ai in normal_accessors:
    acc, base, stride, count = accessor_layout(ai, "VEC3")
    for i in range(count):
        x, y, z = struct.unpack_from("<3f", blob, base + i * stride)
        x /= FACTOR_X
        z /= FACTOR_Z
        length = math.sqrt(x*x + y*y + z*z)
        if length > 1e-12:
            x, y, z = x/length, y/length, z/length
        struct.pack_into("<3f", blob, base + i * stride, x, y, z)

# Build new chunks without dropping any additional GLB chunks.
chunks[bin_index][1] = bytes(blob)
json_bytes = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
chunks = [[kind, payload + (b"\x00" * ((4 - len(payload) % 4) % 4)) if kind == 0x004E4942 else payload]
          for kind, payload in chunks]
chunks[0][1] = json_bytes

out = bytearray(struct.pack("<III", 0x46546C67, 2, 0))
for kind, payload in chunks:
    out += struct.pack("<II", len(payload), kind)
    out += payload
struct.pack_into("<I", out, 8, len(out))

# Unique backup name; never overwrite an existing backup.
stamp = time.strftime("%Y%m%d-%H%M%S")
backup = SRC + f".before_hand_fix-{stamp}.bak"
shutil.copy2(SRC, backup)

tmp = SRC + ".tmp"
with open(tmp, "wb") as f:
    f.write(out)
os.replace(tmp, SRC)

print("SUCCESS: AK-47 forearms widened slightly (8%) across X/Z.")
print("Backup:", backup)
print("Updated:", SRC)
print("Hands, materials, node transforms, and animation data were not changed.")
