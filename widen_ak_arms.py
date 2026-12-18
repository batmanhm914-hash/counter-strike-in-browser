import json, struct, shutil, os, math

src = "public/models/ak47.glb"
backup = src + ".before_arms.bak"

if not os.path.isfile(src):
    raise SystemExit("ERROR: AK47 model not found")

if os.path.exists(backup):
    raise SystemExit("Backup already exists. Original file will not be overwritten.")

data = open(src, "rb").read()

magic, version, total = struct.unpack_from("<III", data, 0)
if magic != 0x46546C67 or version != 2:
    raise SystemExit("Unsupported GLB format")

pos = 12
g = None
bin_data = None

while pos < len(data):
    size, kind = struct.unpack_from("<II", data, pos)
    chunk = data[pos+8:pos+8+size]
    if kind == 0x4E4F534A:
        g = json.loads(chunk.decode().rstrip("\0 "))
    elif kind == 0x004E4942:
        bin_data = bytearray(chunk)
    pos += 8 + size

if g is None or bin_data is None:
    raise SystemExit("Invalid GLB chunks")

def get_positions(mesh):
    result = []
    for primitive in mesh.get("primitives", []):
        ai = primitive.get("attributes", {}).get("POSITION")
        if ai is None:
            continue
        accessor = g["accessors"][ai]
        if accessor["componentType"] != 5126 or accessor["type"] != "VEC3":
            raise ValueError("Unexpected POSITION format")
        bv = g["bufferViews"][accessor["bufferView"]]
        offset = bv.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        stride = bv.get("byteStride", 12)
        for i in range(accessor["count"]):
            result.append((offset + i * stride, ai))
    return result

def eigen_axis(points):
    center = [sum(p[j] for p in points) / len(points) for j in range(3)]
    cov = [[0.0]*3 for _ in range(3)]
    for p in points:
        v = [p[j]-center[j] for j in range(3)]
        for i in range(3):
            for j in range(3):
                cov[i][j] += v[i]*v[j]

    a = cov
    v = [[1.0 if i == j else 0.0 for j in range(3)] for i in range(3)]

    for _ in range(40):
        p, q = max(((0,1),(0,2),(1,2)), key=lambda ij: abs(a[ij[0]][ij[1]]))
        if abs(a[p][q]) < 1e-12:
            break
        angle = 0.5 * math.atan2(2*a[p][q], a[q][q]-a[p][p])
        c, s = math.cos(angle), math.sin(angle)
        for k in range(3):
            apk, aqk = a[p][k], a[q][k]
            a[p][k] = c*apk - s*aqk
            a[q][k] = s*apk + c*aqk
        for k in range(3):
            akp, akq = a[k][p], a[k][q]
            a[k][p] = c*akp - s*akq
            a[k][q] = s*akp + c*akq
        for k in range(3):
            vkp, vkq = v[k][p], v[k][q]
            v[k][p] = c*vkp - s*vkq
            v[k][q] = s*vkp + c*vkq

    idx = max(range(3), key=lambda i: a[i][i])
    axis = [v[j][idx] for j in range(3)]
    length = math.sqrt(sum(x*x for x in axis))
    return center, [x/length for x in axis]

changed = []

for node in g["nodes"]:
    if node.get("name") not in ("ArmR", "ArmL"):
        continue

    mesh = g["meshes"][node["mesh"]]
    refs = get_positions(mesh)
    points = []
    for off, _ in refs:
        points.append(struct.unpack_from("<3f", bin_data, off))

    if len(points) < 10:
        raise SystemExit("Not enough vertices in " + node["name"])

    center, axis = eigen_axis(points)
    factor = 1.10

    for off, _ in refs:
        p = list(struct.unpack_from("<3f", bin_data, off))
        d = [p[j]-center[j] for j in range(3)]
        along = sum(d[j]*axis[j] for j in range(3))
        for j in range(3):
            parallel = along * axis[j]
            perpendicular = d[j] - parallel
            p[j] = center[j] + parallel + perpendicular * factor
        struct.pack_into("<3f", bin_data, off, *p)

    # Update accessor bounds for affected arm mesh
    for primitive in mesh["primitives"]:
        ai = primitive.get("attributes", {}).get("POSITION")
        if ai is None:
            continue
        accessor = g["accessors"][ai]
        bv = g["bufferViews"][accessor["bufferView"]]
        offset = bv.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        stride = bv.get("byteStride", 12)
        vals = [
            struct.unpack_from("<3f", bin_data, offset+i*stride)
            for i in range(accessor["count"])
        ]
        accessor["min"] = [min(p[j] for p in vals) for j in range(3)]
        accessor["max"] = [max(p[j] for p in vals) for j in range(3)]

    changed.append(node["name"])

if set(changed) != {"ArmR", "ArmL"}:
    raise SystemExit("Both arms were not found; no file changed")

shutil.copy2(src, backup)

json_chunk = json.dumps(g, separators=(",", ":")).encode()
json_chunk += b" " * ((4 - len(json_chunk) % 4) % 4)
bin_data += b"\0" * ((4 - len(bin_data) % 4) % 4)

out = bytearray()
out += struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(json_chunk) + 8 + len(bin_data))
out += struct.pack("<II", len(json_chunk), 0x4E4F534A) + json_chunk
out += struct.pack("<II", len(bin_data), 0x004E4942) + bin_data

with open(src, "wb") as f:
    f.write(out)

print("SUCCESS: Both forearms widened by 10%.")
print("Backup:", backup)
print("Original model updated:", src)
