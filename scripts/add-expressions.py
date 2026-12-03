#!/usr/bin/env python3
"""Give riko.vrm the standard expression groups her page drives.

The body in riko.vrm is a PMX -> VRM conversion. It ships 66 MMD morph targets
but an empty blendShapeMaster, so three-vrm exposes no expressions at all: her
face stops blinking, lip-syncing and showing moods while everything else keeps
working. This writes the VRM 0.x expression groups the page asks for, bound to
the morphs the model already carries. Geometry, materials, rig and skinning are
untouched; only the JSON chunk gains the groups.

    python3 scripts/add-expressions.py [riko.vrm]

Safe to run repeatedly: groups that already exist are left alone.
"""

import json
import struct
import sys

# (expression name, VRM 0.x presetName or None, morph target name in the model)
GROUPS = [
    ("A", "a", "\u3042"),
    ("I", "i", "\u3044"),
    ("U", "u", "\u3046"),
    ("E", "e", "\u3048"),
    ("O", "o", "\u304a"),
    ("Blink", "blink", "\u307e\u3070\u305f\u304d"),
    ("Happy", "joy", "\u7b11\u3044"),
    ("Angry", "angry", "\u6012\u308a\u76ee"),
    ("Sad", "sorrow", "\u60b2\u3057\u3080"),
    ("Relaxed", "fun", "\u306a\u3054\u307f"),
    # VRM 0.x has no surprised preset, so three-vrm registers this one under
    # its own name, which is what the page looks for.
    ("Surprised", None, "\u3073\u3063\u304f\u308a"),
]

path = sys.argv[1] if len(sys.argv) > 1 else "riko.vrm"
data = open(path, "rb").read()

magic, version, total = struct.unpack_from("<4sII", data, 0)
if magic != b"glTF" or version != 2 or total != len(data):
    sys.exit(f"{path}: not a valid GLB")

json_len, json_type = struct.unpack_from("<II", data, 12)
if json_type != 0x4E4F534A:
    sys.exit(f"{path}: first chunk is not JSON")

doc = json.loads(data[20:20 + json_len])
vrm = doc.get("extensions", {}).get("VRM")
if not vrm:
    sys.exit(f"{path}: not a VRM 0.x model")

mesh_node = next((n for n in doc["nodes"] if "mesh" in n), None)
if mesh_node is None:
    sys.exit(f"{path}: no meshed node")
mesh_index = mesh_node["mesh"]
morphs = doc["meshes"][mesh_index].get("extras", {}).get("targetNames") or []

master = vrm.setdefault("blendShapeMaster", {})
existing = master.get("blendShapeGroups") or []
taken = {group.get("name") for group in existing}

added, missing = [], []
for name, preset, morph in GROUPS:
    if name in taken:
        continue
    if morph not in morphs:
        missing.append(morph)
        continue
    group = {
        "name": name,
        "binds": [{"mesh": mesh_index, "index": morphs.index(morph), "weight": 100}],
        "materialValues": [],
        "isBinary": False,
    }
    if preset:
        group["presetName"] = preset
    existing.append(group)
    added.append(f"{name}<-{morph}")

if missing:
    print(f"{path}: no morph for {', '.join(missing)} (skipped)")
if not added:
    print(f"{path}: expression groups already present, nothing to do")
    sys.exit(0)

master["blendShapeGroups"] = existing

new_json = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
new_json += b" " * ((4 - len(new_json) % 4) % 4)

out = bytearray()
out += struct.pack("<4sI", b"glTF", 2)
out += struct.pack("<I", 0)
out += struct.pack("<II", len(new_json), 0x4E4F534A)
out += new_json
out += data[20 + json_len:]
struct.pack_into("<I", out, 8, len(out))
open(path, "wb").write(out)

print(f"{path}: added {len(added)} groups ({', '.join(added)}), {len(out)} bytes")
