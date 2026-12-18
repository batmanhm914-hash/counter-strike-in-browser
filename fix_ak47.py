import os, json, struct, shutil, time, math

SRC = "public/models/ak47.glb"

ARM_FACTOR = 1.22
HAND_FACTOR = 1.06

if not os.path.isfile(SRC):
    raise SystemExit("AK47 model not found!")

with open(SRC, "rb") as f:
    raw = f.read()

magic, version, total = struct.unpack_from("<III", raw, 0)

if magic != 0x46546C67 or version != 2 or total != len(raw):
    raise SystemExit("Invalid GLB file")

chunks = []
pos = 12
gltf = None
bin_index = None

while pos < len(raw):
    size, kind = struct.unpack_from("<II", raw, pos)
    payload = raw[pos+8:pos+8+size]

    if len(payload) != size:
        raise SystemExit("Broken GLB chunk")

    chunks.append([kind, payload])

    if kind == 0x4E4F534A:
        gltf = json.loads(payload.decode().rstrip("\0 "))

    elif kind == 0x004E4942:
        bin_index = len(chunks)-1

    pos += 8 + size

if gltf is None or bin_index is None:
    raise SystemExit("Missing GLB data")

blob = bytearray(chunks[bin_index][1])

targets = {
    "ArmR": ARM_FACTOR,
    "ArmL": ARM_FACTOR,
    "HandR": HAND_FACTOR,
    "HandL": HAND_FACTOR
}

nodes = {
    n.get("name"): n
    for n in gltf["nodes"]
    if n.get("name") in targets
}

if set(nodes) != set(targets):
    raise SystemExit("Not all hand and arm meshes were found")

position_ids = set()
normal_ids = set()

for name, node in nodes.items():
    mesh = gltf["meshes"][node["mesh"]]

    for primitive in mesh["primitives"]:
        attrs = primitive["attributes"]
        position_ids.add(attrs["POSITION"])

        if "NORMAL" in attrs:
            normal_ids.add(attrs["NORMAL"])

def layout(index):
    acc = gltf["accessors"][index]

    if acc.get("componentType") != 5126:
        raise ValueError("Unsupported vertex format")

    if acc.get("type") != "VEC3":
        raise ValueError("Unexpected vertex type")

    if "bufferView" not in acc:
        raise ValueError("Sparse accessor unsupported")

    bv = gltf["bufferViews"][acc["bufferView"]]

    if bv.get("buffer", 0) != 0:
        raise ValueError("Unexpected buffer")

    stride = bv.get("byteStride", 12)
    base = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    count = acc["count"]

    if stride < 12 or base + max(0, count-1)*stride + 12 > len(blob):
        raise ValueError("Invalid accessor bounds")

    return acc, base, stride, count

# Each POSITION accessor must belong to only one target mesh.
owner = {}

for name, node in nodes.items():
    mesh = gltf["meshes"][node["mesh"]]
    for primitive in mesh["primitives"]:
        ai = primitive["attributes"]["POSITION"]
        if ai in owner and owner[ai] != name:
            raise SystemExit("Shared POSITION accessor; refusing unsafe edit")
        owner[ai] = name

# Modify geometry.
for ai in position_ids:
    name = owner[ai]
    factor = targets[name]

    acc, base, stride, count = layout(ai)

    points = [
        struct.unpack_from("<3f", blob, base+i*stride)
        for i in range(count)
    ]

    if count < 10:
        raise SystemExit("Too few vertices: " + name)

    cx = sum(p[0] for p in points) / count
    cz = sum(p[2] for p in points) / count

    for i, (x, y, z) in enumerate(points):
        x = cx + (x-cx)*factor
        z = cz + (z-cz)*factor

        struct.pack_into(
            "<3f", blob, base+i*stride,
            x, y, z
        )

    updated = [
        struct.unpack_from("<3f", blob, base+i*stride)
        for i in range(count)
    ]

    acc["min"] = [
        min(p[j] for p in updated)
        for j in range(3)
    ]

    acc["max"] = [
        max(p[j] for p in updated)
        for j in range(3)
    ]

# Transform normals using inverse scale and normalize.
for ai in normal_ids:
    name = None

    for node_name, node in nodes.items():
        mesh = gltf["meshes"][node["mesh"]]
        if any(
            p["attributes"].get("NORMAL") == ai
            for p in mesh["primitives"]
        ):
            name = node_name
            break

    if name is None:
        continue

    factor = targets[name]
    acc, base, stride, count = layout(ai)

    for i in range(count):
        x, y, z = struct.unpack_from(
            "<3f", blob, base+i*stride
        )

        x /= factor
        z /= factor

        length = math.sqrt(x*x+y*y+z*z)

        if length > 1e-10:
            x /= length
            y /= length
            z /= length

        struct.pack_into(
            "<3f", blob, base+i*stride,
            x, y, z
        )

# Preserve original GLB chunks.
chunks[bin_index][1] = bytes(blob)

json_data = json.dumps(
    gltf, separators=(",", ":"), ensure_ascii=False
).encode()

json_data += b" " * ((4-len(json_data)%4)%4)

chunks = [
    [
        kind,
        payload + (
            b"\0" * ((4-len(payload)%4)%4)
            if kind == 0x004E4942 else b""
        )
    ]
    for kind, payload in chunks
]

for i, (kind, payload) in enumerate(chunks):
    if kind == 0x4E4F534A:
        chunks[i][1] = json_data

out = bytearray(
    struct.pack("<III", 0x46546C67, 2, 0)
)

for kind, payload in chunks:
    out += struct.pack("<II", len(payload), kind)
    out += payload

struct.pack_into("<I", out, 8, len(out))

# Backup before replacing original.
backup = SRC + ".backup-" + time.strftime("%Y%m%d-%H%M%S")

shutil.copy2(SRC, backup)

tmp = SRC + ".tmp"

with open(tmp, "wb") as f:
    f.write(out)

os.replace(tmp, SRC)

print("\nSUCCESS!")
print("AK47 hand and forearm geometry updated.")
print("Backup:", backup)
print("Updated:", SRC)
