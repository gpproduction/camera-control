#!/usr/bin/env python3
"""Draws the Camera Control app icon: a PTZ camera on its base with a red tally light.

    python3 Tools/make-icon.py

Writes Resources/AppIcon-1024.png and Resources/AppIcon.icns. Needs Pillow (pip install pillow).
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

S = 4                      # supersampling, for smooth edges
N = 1024 * S
out = Path(__file__).resolve().parent.parent / "Resources"


def px(v):
    return int(v * S)


def rounded_tile():
    """macOS icon grid: an 824 pt tile centred in 1024, corner radius ~185, soft shadow."""
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    shadow = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([px(100), px(112), px(924), px(936)], px(185), fill=(0, 0, 0, 110))
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(px(14))))

    # Vertical gradient, deep slate to near black.
    grad = Image.new("RGBA", (N, N))
    top, bottom = (38, 48, 62), (12, 15, 20)
    gd = ImageDraw.Draw(grad)
    for y in range(N):
        t = y / (N - 1)
        gd.line([(0, y), (N, y)], fill=tuple(int(a + (b - a) * t) for a, b in zip(top, bottom)) + (255,))
    mask = Image.new("L", (N, N), 0)
    ImageDraw.Draw(mask).rounded_rectangle([px(100), px(100), px(924), px(924)], px(185), fill=255)
    img.paste(grad, (0, 0), mask)
    ImageDraw.Draw(img).rounded_rectangle([px(100), px(100), px(924), px(924)], px(185),
                                          outline=(255, 255, 255, 38), width=px(3))
    return img


def camera(img):
    d = ImageDraw.Draw(img)
    body = (232, 236, 241, 255)
    shade = (176, 186, 198, 255)
    dark = (16, 20, 26, 255)

    # Base and yoke.
    d.rounded_rectangle([px(352), px(700), px(672), px(770)], px(28), fill=shade)
    d.rounded_rectangle([px(468), px(612), px(556), px(712)], px(14), fill=shade)
    d.rounded_rectangle([px(300), px(330), px(356), px(640)], px(26), fill=shade)
    d.rounded_rectangle([px(668), px(330), px(724), px(640)], px(26), fill=shade)
    d.rounded_rectangle([px(300), px(590), px(724), px(650)], px(26), fill=shade)

    # Head: a rounded block with a big lens.
    d.rounded_rectangle([px(338), px(268), px(686), px(596)], px(90), fill=body)
    cx, cy = px(512), px(432)
    for r, c in ((128, dark), (104, (44, 62, 84, 255)), (76, (22, 30, 40, 255)), (40, (70, 120, 170, 255))):
        d.ellipse([cx - px(r), cy - px(r), cx + px(r), cy + px(r)], fill=c)
    d.ellipse([cx - px(58), cy - px(62), cx - px(26), cy - px(30)], fill=(255, 255, 255, 170))  # glint

    # Tally light, on air.
    tx, ty, tr = px(624), px(318), px(24)
    glow = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([tx - tr * 2, ty - tr * 2, tx + tr * 2, ty + tr * 2], fill=(239, 65, 54, 150))
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(px(10))))
    ImageDraw.Draw(img).ellipse([tx - tr, ty - tr, tx + tr, ty + tr], fill=(239, 65, 54, 255))


def main():
    img = rounded_tile()
    camera(img)
    icon = img.resize((1024, 1024), Image.LANCZOS)
    out.mkdir(exist_ok=True)
    icon.save(out / "AppIcon-1024.png")
    icon.save(out / "AppIcon.icns", sizes=[(16, 16), (32, 32), (64, 64), (128, 128), (256, 256), (512, 512), (1024, 1024)])
    print("Wrote", out / "AppIcon-1024.png", "and", out / "AppIcon.icns")


if __name__ == "__main__":
    main()
