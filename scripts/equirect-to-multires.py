#!/usr/bin/env python3
"""
Convert an equirectangular panorama into Pannellum "multires" cube tiles.

Pure numpy + Pillow port of pannellum/utils/multires/generate.py (2.5.6) that
needs no Hugin/nona. Same layout, so the output works with Pannellum's
multires viewer:

    <out>/<level>/<face><row>_<col>.jpg     faces: f b u d l r
    <out>/fallback/<face>.jpg

Usage:
    python3 scripts/equirect-to-multires.py source-panos/chall2.webp \
        public/img/challs/chall2 --base-path /img/challs/chall2

Prints the "multiRes" block to paste into secret_challs.json.
"""
import argparse
import json
import math
import os
import shutil

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

FACES = {
    'f': (0, 0),
    'b': (180, 0),
    'u': (0, 90),
    'd': (0, -90),
    'l': (-90, 0),
    'r': (90, 0),
}


def render_face(src, size, yaw_deg, pitch_deg, chunk=256):
    """Sample one size x size cube face (90 deg FOV) from the equirect src (H, W, 3 uint8)."""
    H, W, _ = src.shape
    yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
    cy, sy, cp, sp = math.cos(yaw), math.sin(yaw), math.cos(pitch), math.sin(pitch)
    out = np.empty((size, size, 3), dtype=np.uint8)
    u = (2 * (np.arange(size) + 0.5) / size - 1).astype(np.float64)
    srcf = src
    for r0 in range(0, size, chunk):
        r1 = min(size, r0 + chunk)
        v = 2 * (np.arange(r0, r1) + 0.5) / size - 1
        uu, vv = np.meshgrid(u, v)
        x, y, z = uu, -vv, np.ones_like(uu)
        y2 = y * cp + z * sp
        z2 = -y * sp + z * cp
        x3 = x * cy + z2 * sy
        z3 = -x * sy + z2 * cy
        lon = np.arctan2(x3, z3)
        lat = np.arctan2(y2, np.hypot(x3, z3))
        px = (lon / (2 * math.pi) + 0.5) * W - 0.5
        py = (0.5 - lat / math.pi) * H - 0.5
        x0 = np.floor(px).astype(np.int64)
        y0 = np.floor(py).astype(np.int64)
        fx = (px - x0)[..., None]
        fy = (py - y0)[..., None]
        xa, xb = x0 % W, (x0 + 1) % W
        ya, yb = np.clip(y0, 0, H - 1), np.clip(y0 + 1, 0, H - 1)
        a = srcf[ya, xa].astype(np.float32)
        b = srcf[ya, xb].astype(np.float32)
        c = srcf[yb, xa].astype(np.float32)
        d = srcf[yb, xb].astype(np.float32)
        top = a + (b - a) * fx
        bot = c + (d - c) * fx
        out[r0:r1] = np.clip(top + (bot - top) * fy + 0.5, 0, 255).astype(np.uint8)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('input')
    ap.add_argument('output')
    ap.add_argument('--base-path', required=True, help='URL path the output dir is served at, e.g. /img/challs/chall2')
    ap.add_argument('--tile-size', type=int, default=512)
    ap.add_argument('--fallback-size', type=int, default=1024)
    ap.add_argument('--cube-size', type=int, default=0)
    ap.add_argument('--quality', type=int, default=85)
    args = ap.parse_args()

    img = Image.open(args.input).convert('RGB')
    W, H = img.size
    src = np.asarray(img)
    del img

    cube = args.cube_size or 8 * int(W / math.pi / 8)
    tile = min(args.tile_size, cube)
    levels = int(math.ceil(math.log(float(cube) / tile, 2))) + 1

    if os.path.exists(args.output):
        shutil.rmtree(args.output)
    os.makedirs(os.path.join(args.output, 'fallback'))

    count = 0
    for letter, (yaw, pitch) in FACES.items():
        face = Image.fromarray(render_face(src, cube, yaw, pitch))
        face.resize((args.fallback_size, args.fallback_size), Image.LANCZOS).save(
            os.path.join(args.output, 'fallback', letter + '.jpg'), quality=args.quality)
        size = cube
        for level in range(levels, 0, -1):
            os.makedirs(os.path.join(args.output, str(level)), exist_ok=True)
            if level < levels:
                face = face.resize((size, size), Image.LANCZOS)
            n = int(math.ceil(size / tile))
            for i in range(n):
                for j in range(n):
                    face.crop((j * tile, i * tile, min(size, (j + 1) * tile), min(size, (i + 1) * tile))).save(
                        os.path.join(args.output, str(level), f'{letter}{i}_{j}.jpg'), quality=args.quality)
                    count += 1
            size //= 2
        print(f'face {letter} done', flush=True)

    multires = {
        'basePath': args.base_path,
        'path': '/%l/%s%y_%x',
        'fallbackPath': '/fallback/%s',
        'extension': 'jpg',
        'tileResolution': tile,
        'maxLevel': levels,
        'cubeResolution': cube,
    }
    print(f'{count} tiles written to {args.output}')
    print(json.dumps({'multiRes': multires}, indent=4))


if __name__ == '__main__':
    main()
