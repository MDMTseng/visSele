"""Draw icon.ico, the launcher's exe icon: the company X on a white tile.

    python UI/Launcher/icon/make_icon.py

The two bars were measured off a photograph of the business card, not taken
from the logo artwork. If the original file turns up, replace icon.ico with an
export of it and delete this script. Needs Pillow.
"""
import os
from PIL import Image, ImageDraw

DARK, TEAL, WHITE, EDGE = (34, 32, 33), (100, 187, 174), (255, 255, 255), (196, 202, 204)
SIZES = [16, 20, 24, 32, 48, 64, 128, 256]
SHEAR = 0.042                      # the card was photographed slightly turned
BARS = {                           # edge lines, in photo pixels
    'dark_top': ((77, 72), (1043, 768)), 'dark_bottom': ((81, 407), (1045, 870)),
    'teal_top': ((320, 905), (1136, 275)), 'teal_bottom': ((325, 1163), (1136, 375)),
}


def polygons(thicken):
    line = {}
    for k, ((x1, y1), (x2, y2)) in BARS.items():
        y1, y2 = y1 + SHEAR * x1, y2 + SHEAR * x2
        m = (y2 - y1) / (x2 - x1)
        line[k] = (m, y1 - m * x1 + (thicken if k.endswith('bottom') else -thicken))

    def at(k, x): return (x, line[k][0] * x + line[k][1])
    def cross(a, b): return at(a, (line[b][1] - line[a][1]) / (line[a][0] - line[b][0]))
    n, e = cross('dark_top', 'teal_top'), cross('dark_top', 'teal_bottom')
    s, w = cross('dark_bottom', 'teal_bottom'), cross('dark_bottom', 'teal_top')
    # The crossing itself stays blank: that diamond is part of the logo.
    return [
        (DARK, [at('dark_top', 78), n, w, at('dark_bottom', 78)]),
        (DARK, [e, at('dark_top', 1044), at('dark_bottom', 1044), s]),
        (TEAL, [n, at('teal_top', 1136), at('teal_bottom', 1136), e]),
        (TEAL, [w, s, at('teal_bottom', 322), at('teal_top', 322)]),
    ]


def render(size):
    small = size <= 32
    ss = 4 if size >= 128 else 16
    n = size * ss
    im = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    pad = 0 if size <= 48 else n * 0.03
    d.rounded_rectangle([pad, pad, n - 1 - pad, n - 1 - pad], n * (0.16 if small else 0.2),
                        fill=WHITE, outline=EDGE, width=ss if small else max(1, int(n * 0.008)))
    # Small sizes: thicker bars, less margin, or the thin ends vanish.
    polys = polygons(26 if size <= 24 else 14 if small else 0)
    xs = [x for _, p in polys for x, _ in p]
    ys = [y for _, p in polys for _, y in p]
    k = n * (0.82 if small else 0.68) / max(max(xs) - min(xs), max(ys) - min(ys))
    ox, oy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    for colour, p in polys:
        d.polygon([(n / 2 + k * (x - ox), n / 2 + k * (y - oy)) for x, y in p], fill=colour)
    return im.resize((size, size), Image.LANCZOS)


if __name__ == '__main__':
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icon.ico')
    images = [render(s) for s in SIZES]
    images[-1].save(out, sizes=[(s, s) for s in SIZES], append_images=images[:-1])
    print(out, os.path.getsize(out), 'bytes')
