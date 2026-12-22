import struct, json, subprocess, os, tempfile

src = 'public/models/dust2_a.webp.glb'
out = 'public/models/dust2_optimized.glb'

with open(src, 'rb') as f:
    magic, version, total = struct.unpack('<III', f.read(12))
    if magic != 0x46546C67 or version != 2:
        raise SystemExit('فرمت GLB معتبر نیست')

    jlen, jtype = struct.unpack('<II', f.read(8))
    doc = json.loads(f.read(jlen).decode().rstrip('\0 '))
    blen, btype = struct.unpack('<II', f.read(8))
    binary = bytearray(f.read(blen))

if jtype != 0x4E4F534A or btype != 0x004E4942:
    raise SystemExit('ساختار GLB پشتیبانی نمی‌شود')

views = doc['bufferViews']
images = doc.get('images', [])
replacements = {}

print('تعداد تصاویر:', len(images))
print('در حال فشرده‌سازی...')

with tempfile.TemporaryDirectory() as tmp:
    for i, img in enumerate(images):
        if 'bufferView' not in img:
            continue

        vi = img['bufferView']
        v = views[vi]
        start = v.get('byteOffset', 0)
        size = v['byteLength']
        data = bytes(binary[start:start+size])

        if data[:4] != b'RIFF' or data[8:12] != b'WEBP':
            print('تصویر', i, 'WebP نیست؛ بدون تغییر')
            continue

        # خواندن ابعاد WebP
        p = 12
        w = h = None
        while p + 8 <= len(data):
            kind = data[p:p+4]
            n = struct.unpack('<I', data[p+4:p+8])[0]
            x = data[p+8:p+8+n]
            if kind == b'VP8X' and len(x) >= 10:
                w = 1 + int.from_bytes(x[4:7], 'little')
                h = 1 + int.from_bytes(x[7:10], 'little')
                break
            if kind == b'VP8L' and len(x) >= 5:
                b1,b2,b3,b4 = x[1:5]
                w = 1+b1+((b2&63)<<8)
                h = 1+((b2>>6)&3)+(b3<<2)+((b4&15)<<10)
                break
            if kind == b'VP8 ' and len(x) >= 10:
                w = struct.unpack('<H',x[6:8])[0]&0x3fff
                h = struct.unpack('<H',x[8:10])[0]&0x3fff
                break
            p += 8+n+(n%2)

        if not w or not h or max(w,h) <= 1024:
            print(i, img.get('name',''), 'بدون تغییر')
            continue

        inp = os.path.join(tmp, f'{i}.webp')
        outp = os.path.join(tmp, f'{i}_small.webp')

        with open(inp, 'wb') as f:
            f.write(data)

        subprocess.run([
            'cwebp', '-quiet', '-q', '90',
            '-resize', '1024', '1024',
            inp, '-o', outp
        ], check=True)

        with open(outp, 'rb') as f:
            newdata = f.read()

        replacements[vi] = newdata
        print(i, img.get('name',''), f'{w}x{h}',
              f'{size//1024}KB -> {len(newdata)//1024}KB')

# بررسی هم‌پوشانی محدوده‌ها
ranges = []
for vi, newdata in replacements.items():
    v = views[vi]
    a = v.get('byteOffset', 0)
    b = a + v['byteLength']
    ranges.append((a,b,vi,newdata))

ranges.sort()
for i in range(1, len(ranges)):
    if ranges[i][0] < ranges[i-1][1]:
        raise SystemExit('خطا: محدوده تصاویر هم‌پوشانی دارد؛ فایل ساخته نشد.')

# ساخت باینری جدید و اصلاح offsetها
result = bytearray()
cursor = 0
delta = 0

for a,b,vi,newdata in ranges:
    result.extend(binary[cursor:a])
    while len(result) % 4:
        result.append(0)

    views[vi]['byteOffset'] = len(result)
    views[vi]['byteLength'] = len(newdata)
    result.extend(newdata)
    cursor = b

    # اصلاح offset سایر bufferViewها در ادامه
    delta += len(newdata) - (b-a)

result.extend(binary[cursor:])

# اصلاح offset تمام bufferViewهایی که بعد از تصاویر قرار دارند
for v in views:
    if v.get('byteOffset') is not None:
        old = v['byteOffset']
        # offsetهای تصاویر قبلاً اصلاح شده‌اند
        if not any(v is views[vi] for _,_,vi,_ in ranges):
            shift = sum(len(nd)-(b-a) for a,b,vi,nd in ranges
                        if b <= old)
            v['byteOffset'] = old + shift

doc['buffers'][0]['byteLength'] = len(result)

while len(result) % 4:
    result.append(0)

jdata = json.dumps(doc, separators=(',', ':')).encode()
while len(jdata) % 4:
    jdata += b' '

total_len = 12 + 8 + len(jdata) + 8 + len(result)

with open(out, 'wb') as f:
    f.write(struct.pack('<III', 0x46546C67, 2, total_len))
    f.write(struct.pack('<II', len(jdata), 0x4E4F534A))
    f.write(jdata)
    f.write(struct.pack('<II', len(result), 0x004E4942))
    f.write(result)

print('\nفایل جدید ساخته شد:', out)
print('حجم فایل اصلی:', os.path.getsize(src)//1024//1024, 'MB')
print('حجم فایل جدید:', os.path.getsize(out)//1024//1024, 'MB')
