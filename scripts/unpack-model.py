#!/usr/bin/env python3
"""Unpacks the newest model archive in the repository root.

VRoid and most PMX-to-VRM converters hand you a zip, and the web uploader
accepts it, so that zip is what tends to land in the repository. This pulls the
largest .vrm out of the newest *.vrm.zip and writes it to raw-model.vrm; the
workflow then shrinks it into riko.vrm.

    python3 scripts/unpack-model.py [output]
"""

import glob
import os
import sys
import zipfile

output = sys.argv[1] if len(sys.argv) > 1 else "raw-model.vrm"

zips = sorted(glob.glob("*.vrm.zip"), key=os.path.getmtime)
if not zips:
    sys.exit("no *.vrm.zip in the repository root")

newest = zips[-1]
with zipfile.ZipFile(newest) as archive:
    models = [
        info
        for info in archive.infolist()
        if info.filename.lower().endswith(".vrm")
        and not info.filename.startswith("__MACOSX/")
        and not info.filename.rsplit("/", 1)[-1].startswith("._")
    ]
    if not models:
        sys.exit(f"no .vrm inside {newest}")
    biggest = max(models, key=lambda info: info.file_size)
    with open(output, "wb") as handle:
        handle.write(archive.read(biggest))

print(f"{newest} -> {output} ({biggest.filename}, {biggest.file_size} bytes)")
