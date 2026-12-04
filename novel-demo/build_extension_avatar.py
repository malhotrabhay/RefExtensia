"""Build the Extenxia browser-extension avatar from a full-body portrait.

Reuses the novel demo's anime background remover, then derives the expression
sprites (neutral/happy/sad/angry/surprised/talk/blink) with local face warps and
small painted details. Face landmarks are placed by hand per character (see
CHARACTERS) because MediaPipe cannot find a face this small and stylised.

    python build_extension_avatar.py rikka ../rikka.jpeg ../extension/avatar/rikka
    python build_extension_avatar.py makima ../makima.webp ../extension/avatar/makima

Extra Makima poses only get the frames the overlay needs (see `frames`) and are
written as `<pose>-<frame>.png`:

    python build_extension_avatar.py makima-idle1 "../makima idle.jpeg" ../extension/avatar/makima
    python build_extension_avatar.py makima-idle2 "../makima idle 2.jpeg" ../extension/avatar/makima
    python build_extension_avatar.py makima-acting "../makima prof.png" ../extension/avatar/makima
    python build_extension_avatar.py makima-looking "../makima looking back.jpeg" ../extension/avatar/makima
"""
import argparse
import io
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parent))

SCALE = 3  # work at 3x so strokes stay smooth, then downsample
OUT_HEIGHT = 900

# Feature positions in each source image, measured by hand. Eyes are listed viewer's left first.
# `resize` scales the source so its face matches the size the painted details are tuned for;
# positions are in source pixels, sizes (eye_cover, mouth_erase, ...) are after resizing.
FACE_FRAMES = ['neutral', 'blink', 'talk']
CHARACTERS = {
    'rikka': {  # rikka.jpeg (260x769), opaque background
        'name': 'Rikka', 'remove_background': True,
        'left_eye': (118, 89), 'right_eye': (160, 80), 'mouth': (143, 114),
        'eye_radius': (13, 10), 'eye_cover': (11, 7.5), 'mouth_erase': (8, 4),
        'cheek_l': (112, 104), 'cheek_r': (166, 97), 'tear_offset': (8, 10),
        'vein': (174, 40), 'sweat': (192, 62),
    },
    'makima': {  # makima.webp (514x857), already transparent
        'name': 'Makima', 'remove_background': False,
        'left_eye': (249, 84), 'right_eye': (282, 79), 'mouth': (269, 107),
        'eye_radius': (9, 6), 'eye_cover': (9.5, 5.5), 'mouth_erase': (11.5, 3.5),
        'cheek_l': (248, 97), 'cheek_r': (285, 93), 'tear_offset': (6, 7),
        'vein': (296, 52), 'sweat': (313, 72),
    },
    'makima-idle1': {  # makima idle.jpeg (472x650), three-quarter view
        'name': 'Makima', 'pose': 'idle1', 'remove_background': True, 'resize': 1.4, 'frames': FACE_FRAMES,
        'left_eye': (257, 43), 'right_eye': (277, 49), 'mouth': (265, 64),
        'eye_cover': (10, 6), 'mouth_erase': (12, 3.5), 'cheek_l': (258, 54),
    },
    'makima-idle2': {  # makima idle 2.jpeg (416x737), black background
        'name': 'Makima', 'pose': 'idle2', 'remove_background': True, 'resize': 1.5, 'frames': FACE_FRAMES,
        'left_eye': (196, 107), 'right_eye': (221, 107), 'mouth': (208, 128),
        'eye_cover': (9.5, 6), 'mouth_erase': (11.5, 3.5), 'cheek_l': (197, 115),
    },
    'makima-acting': {  # makima prof.png (674x1200), already transparent
        'name': 'Makima', 'pose': 'acting', 'remove_background': False, 'resize': 1.0, 'frames': FACE_FRAMES,
        'left_eye': (275, 120), 'right_eye': (326, 120), 'mouth': (300, 157),
        'eye_cover': (11, 6), 'mouth_erase': (13, 3), 'cheek_l': (276, 130),
    },
    'makima-looking': {  # makima looking back.jpeg (273x732); her face is hidden, so one frame
        'name': 'Makima', 'pose': 'looking', 'remove_background': True, 'frames': ['neutral'],
    },
}

LEFT_EYE = RIGHT_EYE = MOUTH = CHEEK_L = CHEEK_R = VEIN = SWEAT = (0, 0)
EYE_RX = EYE_RY = 0
EYE_COVER = MOUTH_ERASE = TEAR_OFFSET = (0, 0)


def px(p):
    return (p[0] * SCALE, p[1] * SCALE)


def local_scale(img, center, rx, ry, sx=1.0, sy=1.0, dy=0.0):
    """Scale a soft elliptical patch of the image about `center` (and optionally shift it)."""
    h, w = img.shape[:2]
    cx, cy = px(center)
    rx, ry = rx * SCALE, ry * SCALE
    gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    d = np.sqrt(((gx - cx) / (rx * 1.6)) ** 2 + ((gy - cy) / (ry * 1.6)) ** 2)
    weight = np.clip(1.0 - d, 0, 1) ** 0.6
    weight = weight * weight * (3 - 2 * weight)
    map_x = gx - weight * (gx - cx) * (1 / sx - 1)
    map_y = gy - weight * (gy - cy) * (1 / sy - 1) - weight * dy * SCALE
    return cv2.remap(img, map_x.astype(np.float32), map_y.astype(np.float32), cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def skin_color(img, center, r=5):
    cx, cy = [int(v * SCALE) for v in center]
    patch = img[cy - r * SCALE : cy + r * SCALE, cx - r * SCALE : cx + r * SCALE, :3].reshape(-1, 3)
    return tuple(int(v) for v in np.median(patch, axis=0))


def overlay(base, draw_fn, blur=0.0):
    layer = Image.new('RGBA', base.size, (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(layer))
    if blur:
        # Blur premultiplied so transparent (black) pixels don't darken the soft edges.
        layer = layer.convert('RGBa').filter(ImageFilter.GaussianBlur(blur * SCALE)).convert('RGBA')
    return Image.alpha_composite(base, layer)


def erase_mouth(base, skin):
    def draw(d):
        x, y = px(MOUTH)
        rx, ry = MOUTH_ERASE
        d.ellipse([x - rx * SCALE, y - ry * SCALE, x + rx * SCALE, y + ry * SCALE], fill=skin + (255,))

    return overlay(base, draw, blur=1.2)


MOUTH_DARK = (120, 52, 52, 255)


def mouth_line(base, kind, skin):
    base = erase_mouth(base, skin)

    def draw(d):
        x, y = px(MOUTH)
        w = SCALE
        if kind == 'smile':
            d.arc([x - 7 * w, y - 6 * w, x + 7 * w, y + 4 * w], 20, 160, fill=MOUTH_DARK, width=int(1.4 * w))
        elif kind == 'open_smile':
            d.chord([x - 7 * w, y - 4 * w, x + 7 * w, y + 7 * w], 0, 180, fill=MOUTH_DARK)
            d.chord([x - 4 * w, y + 1 * w, x + 4 * w, y + 7 * w], 0, 180, fill=(224, 120, 120, 255))
        elif kind == 'frown':
            d.arc([x - 6 * w, y, x + 6 * w, y + 9 * w], 200, 340, fill=MOUTH_DARK, width=int(1.4 * w))
        elif kind == 'flat':
            d.line([x - 6 * w, y + w, x + 6 * w, y - w], fill=MOUTH_DARK, width=int(1.5 * w))
        elif kind == 'o':
            d.ellipse([x - 3.2 * w, y - 4.2 * w, x + 3.2 * w, y + 4.2 * w], fill=MOUTH_DARK)
            d.ellipse([x - 1.8 * w, y + 0.5 * w, x + 1.8 * w, y + 3.4 * w], fill=(224, 120, 120, 255))
        elif kind == 'talk':
            d.ellipse([x - 4.4 * w, y - 3 * w, x + 4.4 * w, y + 4.2 * w], fill=MOUTH_DARK)
            d.ellipse([x - 2.6 * w, y + 0.8 * w, x + 2.6 * w, y + 3.8 * w], fill=(224, 120, 120, 255))

    return overlay(base, draw, blur=0.15)


def blush(base, strength=90):
    def draw(d):
        for c in (CHEEK_L, CHEEK_R):
            x, y = px(c)
            d.ellipse([x - 9 * SCALE, y - 4.5 * SCALE, x + 9 * SCALE, y + 4.5 * SCALE], fill=(255, 110, 130, strength))

    return overlay(base, draw, blur=2.2)


def tear(base):
    def draw(d):
        for c, side in ((LEFT_EYE, -1), (RIGHT_EYE, 1)):
            x, y = px(c)
            x += side * TEAR_OFFSET[0] * SCALE
            y += TEAR_OFFSET[1] * SCALE
            d.ellipse([x - 2 * SCALE, y, x + 2 * SCALE, y + 7 * SCALE], fill=(170, 215, 255, 220))
            d.ellipse([x - 1 * SCALE, y + 1 * SCALE, x - 0.2 * SCALE, y + 3 * SCALE], fill=(255, 255, 255, 230))

    return overlay(base, draw, blur=0.2)


def vein(base):
    def draw(d):
        x, y = px(VEIN)
        w = SCALE * 1.5
        red = (214, 40, 40, 255)
        for dx, dy in ((-1, -1), (1, -1), (-1, 1), (1, 1)):
            d.arc([x + dx * 5 * w - 6 * w, y + dy * 5 * w - 6 * w, x + dx * 5 * w + 6 * w, y + dy * 5 * w + 6 * w],
                  {(-1, -1): 0, (1, -1): 90, (1, 1): 180, (-1, 1): 270}[(dx, dy)], {(-1, -1): 90, (1, -1): 180, (1, 1): 270, (-1, 1): 360}[(dx, dy)],
                  fill=red, width=int(1.6 * w))

    return overlay(base, draw)


def sweat(base):
    def draw(d):
        x, y = px(SWEAT)
        w = SCALE
        d.polygon([(x, y - 7 * w), (x - 3.4 * w, y), (x + 3.4 * w, y)], fill=(160, 210, 255, 240))
        d.ellipse([x - 3.4 * w, y - 3 * w, x + 3.4 * w, y + 3.6 * w], fill=(160, 210, 255, 240))

    return overlay(base, draw, blur=0.15)


def closed_eyes(base, skin):
    def draw(d):
        for c in (LEFT_EYE, RIGHT_EYE):
            x, y = px(c)
            w = SCALE
            rx, ry = EYE_COVER
            d.ellipse([x - rx * w, y - ry * w, x + rx * w, y + ry * w], fill=skin + (255,))
            d.arc([x - (rx - 1) * w, y - (ry - 0.5) * w, x + (rx - 1) * w, y + (ry - 2.5) * w], 25, 155,
                  fill=(40, 30, 55, 255), width=int(1.8 * w))

    return overlay(base, draw, blur=0.6)


def eyes(img, sy, dy=0.0, sx=1.0):
    img = local_scale(img, LEFT_EYE, EYE_RX, EYE_RY, sx=sx, sy=sy, dy=dy)
    return local_scale(img, RIGHT_EYE, EYE_RX, EYE_RY, sx=sx, sy=sy, dy=dy)


def drop_specks(cut):
    """Clears small islands the background remover leaves behind, keeping the figure."""
    rgba = np.asarray(cut).copy()
    count, labels, stats, _ = cv2.connectedComponentsWithStats((rgba[..., 3] > 16).astype(np.uint8), connectivity=8)
    if count <= 2:
        return cut
    areas = stats[1:, cv2.CC_STAT_AREA]
    small = 1 + np.flatnonzero(areas < areas.max() * 0.02)
    rgba[np.isin(labels, small), 3] = 0
    return Image.fromarray(rgba, 'RGBA')


def write_manifest(out_dir, config, frames, size):
    path = out_dir / 'sprites.json'
    data = json.loads(path.read_text()) if path.is_file() else {}
    data['name'] = config['name']
    if config.get('pose'):
        data.setdefault('poses', {})[config['pose']] = {'width': size[0], 'height': size[1], 'sprites': frames}
    else:
        data.update({'width': size[0], 'height': size[1], 'sprites': frames})
    path.write_text(json.dumps(data, indent=2) + '\n')


def build(character: str, source: Path, out_dir: Path) -> None:
    config = CHARACTERS[character]
    if config['remove_background']:
        from backend.pipeline.bg_remover import remove_anime_background

        cut = drop_specks(Image.open(io.BytesIO(remove_anime_background(source.read_bytes()))).convert('RGBA'))
    else:
        cut = Image.open(source).convert('RGBA')
    bbox = cut.getbbox()
    cut = cut.crop(bbox)
    factor = config.get('resize', 1.0)
    if factor != 1.0:
        cut = cut.resize((round(cut.width * factor), round(cut.height * factor)), Image.Resampling.LANCZOS)
    off = np.array(bbox[:2])  # the cut-out was cropped; shift feature coordinates
    global LEFT_EYE, RIGHT_EYE, MOUTH, CHEEK_L, CHEEK_R, VEIN, SWEAT
    global EYE_RX, EYE_RY, EYE_COVER, MOUTH_ERASE, TEAR_OFFSET
    if 'mouth' in config:
        LEFT_EYE, RIGHT_EYE, MOUTH, CHEEK_L, CHEEK_R, VEIN, SWEAT = [
            tuple((np.array(config.get(k, config['mouth'])) - off) * factor)
            for k in ('left_eye', 'right_eye', 'mouth', 'cheek_l', 'cheek_r', 'vein', 'sweat')
        ]
        EYE_RX, EYE_RY = config.get('eye_radius', (0, 0))
        EYE_COVER, MOUTH_ERASE, TEAR_OFFSET = config['eye_cover'], config['mouth_erase'], config.get('tear_offset', (0, 0))
    big = cut.resize((cut.width * SCALE, cut.height * SCALE), Image.Resampling.LANCZOS)
    frames = config.get('frames', ['neutral', 'blink', 'talk', 'happy', 'sad', 'angry', 'surprised'])
    if frames == ['neutral']:
        return save_sprites(out_dir, config, {'neutral': big})
    skin = skin_color(np.asarray(big), MOUTH, r=3)

    def arr(i):
        return np.asarray(i).copy()

    def im(a):
        return Image.fromarray(a, 'RGBA')

    base_a = arr(big)
    makers = {
        'neutral': lambda: big,
        'blink': lambda: closed_eyes(big, skin_color(np.asarray(big), (CHEEK_L[0], CHEEK_L[1] - 1), r=2)),
        'talk': lambda: mouth_line(big, 'talk', skin),
        'happy': lambda: blush(mouth_line(im(eyes(base_a, 0.55, dy=-0.5)), 'open_smile', skin)),
        'sad': lambda: tear(mouth_line(im(eyes(base_a, 0.8, dy=1.0)), 'frown', skin)),
        'angry': lambda: vein(mouth_line(im(eyes(base_a, 0.7, dy=0.6)), 'flat', skin)),
        'surprised': lambda: sweat(mouth_line(im(eyes(base_a, 1.25, sx=1.08)), 'o', skin)),
    }
    save_sprites(out_dir, config, {name: makers[name]() for name in frames})


def save_sprites(out_dir, config, sprites):
    out_dir.mkdir(parents=True, exist_ok=True)
    big = sprites['neutral']
    scale = OUT_HEIGHT / big.height
    size = (round(big.width * scale), OUT_HEIGHT)
    prefix = f"{config['pose']}-" if config.get('pose') else ''
    for name, sprite in sprites.items():
        sprite.resize(size, Image.Resampling.LANCZOS).save(out_dir / f'{prefix}{name}.png', optimize=True)
    write_manifest(out_dir, config, list(sprites), size)
    print('wrote', ', '.join(prefix + name for name in sprites), size)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('character', choices=sorted(CHARACTERS))
    parser.add_argument('source', type=Path)
    parser.add_argument('out_dir', type=Path)
    args = parser.parse_args()
    build(args.character, args.source, args.out_dir)
