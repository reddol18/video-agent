"""유튜브 썸네일 렌더러 (#431).

레이아웃 JSON 을 받아 1280x720 PNG(2MB 이하)를 만든다. LLM 을 호출하지 않는다 —
레이아웃은 사용자 또는 Claude Code 에이전트가 쓰고, 이 모듈은 그리기만 한다.

레이아웃 스키마 (좌표·크기는 모두 캔버스 대비 비율 0.0~1.0, 좌상단 기준):

    {
      "background": {
        "color": "#101010",              # 바탕색 (source 없거나 로드 실패 시)
        "source": "frame:<id>" | "footage:<파일명>" | null,
        "fit": "cover" | "contain",      # 기본 cover
        "focus_x": 0.5, "focus_y": 0.5,  # cover 로 잘릴 때 남길 중심
        "darken": 0.0,                   # 0~0.9, 검정 덮어 어둡게
        "blur": 0                        # 0~40 px 가우시안 블러
      },
      "layers": [                        # 위에서부터 순서대로 덧그림 (최대 30개)
        {"type": "rect", "x":0, "y":0.7, "w":1, "h":0.3, "color":"#000000",
         "opacity":0.6, "radius":0, "border_width":0, "border_color":"#ffffff"},
        {"type": "gradient", "x":0, "y":0.5, "w":1, "h":0.5, "color":"#000000",
         "direction":"down", "from_opacity":0.0, "to_opacity":0.85},
        {"type": "image", "source":"frame:<id>", "x":0.6, "y":0.1, "w":0.35, "h":0.5,
         "fit":"cover", "radius":16, "border_width":6, "border_color":"#ffffff", "opacity":1.0},
        {"type": "text", "text":"한 줄\\n두 줄", "x":0.05, "y":0.62, "font":"Jalnan",
         "size":0.11, "color":"#ffffff", "stroke_width":0.012, "stroke_color":"#000000",
         "align":"left", "max_width":0.9, "line_spacing":1.15,
         "shadow_color":"#000000", "shadow_offset":0.006,
         "bg_color":null, "bg_opacity":0.8, "bg_padding":0.015}
      ]
    }

  - text 의 x 는 align 기준점: left=왼쪽 끝, center=가운데, right=오른쪽 끝. y 는 글 상단.
  - text 의 size / stroke_width / shadow_offset / bg_padding 은 캔버스 높이 대비 비율.
  - max_width 를 주면 그 폭(비율)에서 자동 줄바꿈한다.
  - 폰트(`fonts/`)에는 이모지 글리프가 없다 — 이모지는 네모(두부)로 나온다.
  - 동영상 footage 는 직접 쓸 수 없다. 프레임 캡처 후 `frame:<id>` 로 참조한다.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Callable

from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

WIDTH = 1280
HEIGHT = 720
MAX_BYTES = 2 * 1024 * 1024  # YouTube 썸네일 업로드 한도
MAX_LAYERS = 30

FONTS_DIR = Path(__file__).resolve().parent.parent / "fonts"

# 레이아웃에서 쓰는 짧은 폰트 이름 → fonts/ 파일명.
FONT_FILES: dict[str, str] = {
    "NotoSansKR": "NotoSansKR-Regular.otf",
    "BMDOHYEON": "BMDOHYEON_TTF.TTF",
    "BMJUA": "BMJUA.ttf",
    "Jalnan": "Jalnan.ttf",
    "Cafe24Ssurround": "Cafe24Ssurround.ttf",
    "DungGeunMo": "DungGeunMo.ttf",
    "PF_STARDUST": "PF_STARDUST3.0.ttf",
    "Dongle": "Dongle.ttf",
    "Dovemayo-Wild": "Dovemayo-Wild.ttf",
}
DEFAULT_FONT = "NotoSansKR"

LAYER_TYPES = ("text", "rect", "gradient", "image")

_HEX_RE = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")
# 대략적인 이모지 범위 — 경고용(렌더는 막지 않는다).
_EMOJI_RE = re.compile("[\U0001F000-\U0001FAFF☀-➿️]")


class LayoutError(ValueError):
    """레이아웃 JSON 이 스키마에 맞지 않음."""


SourceResolver = Callable[[str], Path]


# ── 스키마 설명 (에이전트 큐 응답에 그대로 실음) ───────────────────────────────

def layout_schema_doc() -> dict[str, Any]:
    """에이전트가 레이아웃을 쓸 때 참고할 스키마 요약."""
    return {
        "canvas": {"width": WIDTH, "height": HEIGHT, "max_bytes": MAX_BYTES, "format": "png"},
        "coords": "x,y,w,h 는 캔버스 대비 비율(0~1), 좌상단 기준. text 의 size/stroke_width/"
                  "shadow_offset/bg_padding 은 캔버스 높이 대비 비율.",
        "background": {
            "color": "#RRGGBB", "source": "frame:<frame_id> | footage:<루트 이미지 파일명> | null",
            "fit": "cover|contain", "focus_x": "0~1", "focus_y": "0~1",
            "darken": "0~0.9", "blur": "0~40(px)",
        },
        "layers": {
            "max": MAX_LAYERS,
            "rect": ["x", "y", "w", "h", "color", "opacity", "radius(px)", "border_width(px)", "border_color"],
            "gradient": ["x", "y", "w", "h", "color", "direction(down|up|right|left)",
                         "from_opacity", "to_opacity"],
            "image": ["source", "x", "y", "w", "h", "fit(cover|contain)", "focus_x", "focus_y",
                      "radius(px)", "border_width(px)", "border_color", "opacity"],
            "text": ["text(\\n 줄바꿈)", "x(align 기준점)", "y(상단)", "font", "size", "color",
                     "stroke_width", "stroke_color", "align(left|center|right)", "max_width",
                     "line_spacing", "shadow_color", "shadow_offset", "bg_color", "bg_opacity",
                     "bg_padding", "opacity"],
        },
        "fonts": sorted(FONT_FILES.keys()),
        "notes": [
            "폰트에 이모지 글리프가 없다 — 텍스트에 이모지 금지.",
            "동영상 footage 는 직접 못 쓴다. POST publish/frames 로 캡처 후 frame:<id> 사용.",
            "footage: 는 프로젝트 footage 루트 파일명만(하위폴더 금지).",
            "모바일 썸네일은 작게 보인다 — 큰 글자(size 0.09 이상), 굵은 외곽선 권장.",
        ],
    }


# ── 값 정규화 ───────────────────────────────────────────────────────────────

def _num(d: dict, key: str, default: float, lo: float, hi: float) -> float:
    v = d.get(key, default)
    if v is None:
        v = default
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise LayoutError(f"'{key}' 는 숫자여야 합니다 (받은 값: {v!r})")
    return max(lo, min(hi, f))


def _color(v: Any, default: str | None) -> str | None:
    if v is None or v == "":
        return default
    if not isinstance(v, str) or not _HEX_RE.match(v.strip()):
        raise LayoutError(f"색상은 #RRGGBB 형식이어야 합니다 (받은 값: {v!r})")
    s = v.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    return f"#{s.lower()}"


def _choice(d: dict, key: str, options: tuple[str, ...], default: str) -> str:
    v = d.get(key) or default
    if v not in options:
        raise LayoutError(f"'{key}' 는 {'/'.join(options)} 중 하나여야 합니다 (받은 값: {v!r})")
    return v


def _source(v: Any) -> str | None:
    if v is None or v == "":
        return None
    if not isinstance(v, str) or not (v.startswith("frame:") or v.startswith("footage:")):
        raise LayoutError(f"source 는 'frame:<id>' 또는 'footage:<파일명>' 이어야 합니다 (받은 값: {v!r})")
    return v


def validate_layout(layout: Any) -> dict[str, Any]:
    """레이아웃을 검증하고 기본값을 채운 정규화본을 돌려준다. 문제 시 LayoutError."""
    if layout is None:
        layout = {}
    if not isinstance(layout, dict):
        raise LayoutError("레이아웃은 JSON 객체여야 합니다")

    bg_in = layout.get("background") or {}
    if not isinstance(bg_in, dict):
        raise LayoutError("background 는 객체여야 합니다")
    bg = {
        "color": _color(bg_in.get("color"), "#101010"),
        "source": _source(bg_in.get("source")),
        "fit": _choice(bg_in, "fit", ("cover", "contain"), "cover"),
        "focus_x": _num(bg_in, "focus_x", 0.5, 0, 1),
        "focus_y": _num(bg_in, "focus_y", 0.5, 0, 1),
        "darken": _num(bg_in, "darken", 0.0, 0, 0.9),
        "blur": _num(bg_in, "blur", 0, 0, 40),
    }

    layers_in = layout.get("layers") or []
    if not isinstance(layers_in, list):
        raise LayoutError("layers 는 배열이어야 합니다")
    if len(layers_in) > MAX_LAYERS:
        raise LayoutError(f"layers 는 최대 {MAX_LAYERS}개입니다")

    layers: list[dict[str, Any]] = []
    for i, ly in enumerate(layers_in):
        if not isinstance(ly, dict):
            raise LayoutError(f"layers[{i}] 는 객체여야 합니다")
        t = ly.get("type")
        try:
            if t == "rect":
                layers.append({
                    "type": "rect",
                    "x": _num(ly, "x", 0, -1, 2), "y": _num(ly, "y", 0, -1, 2),
                    "w": _num(ly, "w", 1, 0, 3), "h": _num(ly, "h", 0.2, 0, 3),
                    "color": _color(ly.get("color"), "#000000"),
                    "opacity": _num(ly, "opacity", 1, 0, 1),
                    "radius": _num(ly, "radius", 0, 0, 360),
                    "border_width": _num(ly, "border_width", 0, 0, 60),
                    "border_color": _color(ly.get("border_color"), "#ffffff"),
                })
            elif t == "gradient":
                layers.append({
                    "type": "gradient",
                    "x": _num(ly, "x", 0, -1, 2), "y": _num(ly, "y", 0.5, -1, 2),
                    "w": _num(ly, "w", 1, 0, 3), "h": _num(ly, "h", 0.5, 0, 3),
                    "color": _color(ly.get("color"), "#000000"),
                    "direction": _choice(ly, "direction", ("down", "up", "right", "left"), "down"),
                    "from_opacity": _num(ly, "from_opacity", 0, 0, 1),
                    "to_opacity": _num(ly, "to_opacity", 0.85, 0, 1),
                })
            elif t == "image":
                src = _source(ly.get("source"))
                if not src:
                    raise LayoutError("image 레이어에는 source 가 필요합니다")
                layers.append({
                    "type": "image", "source": src,
                    "x": _num(ly, "x", 0.5, -1, 2), "y": _num(ly, "y", 0.1, -1, 2),
                    "w": _num(ly, "w", 0.4, 0.01, 3), "h": _num(ly, "h", 0.4, 0.01, 3),
                    "fit": _choice(ly, "fit", ("cover", "contain"), "cover"),
                    "focus_x": _num(ly, "focus_x", 0.5, 0, 1),
                    "focus_y": _num(ly, "focus_y", 0.5, 0, 1),
                    "radius": _num(ly, "radius", 0, 0, 360),
                    "border_width": _num(ly, "border_width", 0, 0, 60),
                    "border_color": _color(ly.get("border_color"), "#ffffff"),
                    "opacity": _num(ly, "opacity", 1, 0, 1),
                })
            elif t == "text":
                text = ly.get("text")
                if not isinstance(text, str):
                    raise LayoutError("text 레이어의 text 는 문자열이어야 합니다")
                font = ly.get("font") or DEFAULT_FONT
                if font not in FONT_FILES:
                    raise LayoutError(f"알 수 없는 font: {font!r} (사용 가능: {', '.join(sorted(FONT_FILES))})")
                mw = ly.get("max_width")
                layers.append({
                    "type": "text", "text": text[:300], "font": font,
                    "x": _num(ly, "x", 0.05, -1, 2), "y": _num(ly, "y", 0.6, -1, 2),
                    "size": _num(ly, "size", 0.1, 0.01, 0.6),
                    "color": _color(ly.get("color"), "#ffffff"),
                    "stroke_width": _num(ly, "stroke_width", 0.01, 0, 0.08),
                    "stroke_color": _color(ly.get("stroke_color"), "#000000"),
                    "align": _choice(ly, "align", ("left", "center", "right"), "left"),
                    "max_width": None if mw in (None, "") else _num(ly, "max_width", 0.9, 0.05, 1.5),
                    "line_spacing": _num(ly, "line_spacing", 1.15, 0.7, 3),
                    "shadow_color": _color(ly.get("shadow_color"), None),
                    "shadow_offset": _num(ly, "shadow_offset", 0.006, 0, 0.05),
                    "bg_color": _color(ly.get("bg_color"), None),
                    "bg_opacity": _num(ly, "bg_opacity", 0.8, 0, 1),
                    "bg_padding": _num(ly, "bg_padding", 0.015, 0, 0.1),
                    "opacity": _num(ly, "opacity", 1, 0, 1),
                })
            else:
                raise LayoutError(f"type 은 {'/'.join(LAYER_TYPES)} 중 하나여야 합니다 (받은 값: {t!r})")
        except LayoutError as e:
            raise LayoutError(f"layers[{i}]: {e}") from None
    return {"background": bg, "layers": layers}


def default_layout() -> dict[str, Any]:
    """새 썸네일 슬롯의 출발점 — 어두운 바탕 + 하단 큰 제목."""
    return {
        "background": {"color": "#101010", "source": None},
        "layers": [
            {"type": "gradient", "x": 0, "y": 0.45, "w": 1, "h": 0.55, "color": "#000000",
             "direction": "down", "from_opacity": 0.0, "to_opacity": 0.85},
            {"type": "text", "text": "제목을 입력하세요", "x": 0.05, "y": 0.66, "font": "Jalnan",
             "size": 0.12, "color": "#ffffff", "stroke_width": 0.012, "stroke_color": "#000000",
             "align": "left", "max_width": 0.9},
        ],
    }


def text_warnings(layout: dict[str, Any]) -> list[str]:
    """렌더는 되지만 결과가 의도와 다를 수 있는 경고."""
    out: list[str] = []
    for i, ly in enumerate(layout.get("layers", [])):
        if ly.get("type") == "text" and _EMOJI_RE.search(ly.get("text", "")):
            out.append(f"layers[{i}]: 이모지는 폰트에 글리프가 없어 네모로 나옵니다")
    return out


# ── 그리기 ─────────────────────────────────────────────────────────────────

def _rgb(hex_color: str) -> tuple[int, int, int]:
    s = hex_color.lstrip("#")
    return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)


def _load_font(name: str, px: int) -> ImageFont.FreeTypeFont:
    path = FONTS_DIR / FONT_FILES.get(name, FONT_FILES[DEFAULT_FONT])
    if not path.exists():
        path = FONTS_DIR / FONT_FILES[DEFAULT_FONT]
    return ImageFont.truetype(str(path), size=max(6, px))


def _fit_image(img: Image.Image, w: int, h: int, fit: str, fx: float, fy: float) -> Image.Image:
    """RGBA w x h 로 맞춘다. contain 은 남는 영역 투명."""
    img = img.convert("RGBA")
    if fit == "cover":
        return ImageOps.fit(img, (w, h), method=Image.Resampling.LANCZOS, centering=(fx, fy))
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    c = ImageOps.contain(img, (w, h), method=Image.Resampling.LANCZOS)
    out.paste(c, ((w - c.width) // 2, (h - c.height) // 2), c)
    return out


def _open_source(source: str, resolve: SourceResolver) -> Image.Image:
    path = resolve(source)
    with Image.open(path) as im:
        im.load()
        return im.copy()


def _round_mask(w: int, h: int, radius: int) -> Image.Image:
    m = Image.new("L", (w, h), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, w - 1, h - 1), radius=radius, fill=255)
    return m


def _box(ly: dict) -> tuple[int, int, int, int]:
    x, y = round(ly["x"] * WIDTH), round(ly["y"] * HEIGHT)
    w, h = max(1, round(ly["w"] * WIDTH)), max(1, round(ly["h"] * HEIGHT))
    return x, y, w, h


def _draw_rect(canvas: Image.Image, ly: dict) -> None:
    x, y, w, h = _box(ly)
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    a = round(255 * ly["opacity"])
    bw = round(ly["border_width"])
    d.rounded_rectangle(
        (x, y, x + w - 1, y + h - 1), radius=round(ly["radius"]),
        fill=(*_rgb(ly["color"]), a),
        outline=(*_rgb(ly["border_color"]), 255) if bw > 0 else None,
        width=bw,
    )
    canvas.alpha_composite(layer)


def _draw_gradient(canvas: Image.Image, ly: dict) -> None:
    x, y, w, h = _box(ly)
    vertical = ly["direction"] in ("down", "up")
    n = h if vertical else w
    a0, a1 = ly["from_opacity"], ly["to_opacity"]
    if ly["direction"] in ("up", "left"):
        a0, a1 = a1, a0
    ramp = Image.new("L", (1, n) if vertical else (n, 1))
    ramp.putdata([round(255 * (a0 + (a1 - a0) * (i / max(1, n - 1)))) for i in range(n)])
    alpha = ramp.resize((w, h))
    grad = Image.new("RGBA", (w, h), (*_rgb(ly["color"]), 255))
    grad.putalpha(alpha)
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    layer.paste(grad, (x, y))
    canvas.alpha_composite(layer)


def _draw_image(canvas: Image.Image, ly: dict, resolve: SourceResolver) -> None:
    x, y, w, h = _box(ly)
    img = _fit_image(_open_source(ly["source"], resolve), w, h, ly["fit"], ly["focus_x"], ly["focus_y"])
    radius = round(ly["radius"])
    if radius > 0:
        mask = _round_mask(w, h, radius)
        img.putalpha(Image.composite(img.getchannel("A"), Image.new("L", (w, h), 0), mask))
    if ly["opacity"] < 1:
        img.putalpha(img.getchannel("A").point(lambda v: round(v * ly["opacity"])))
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    layer.paste(img, (x, y), img)
    canvas.alpha_composite(layer)
    bw = round(ly["border_width"])
    if bw > 0:
        border = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        ImageDraw.Draw(border).rounded_rectangle(
            (x, y, x + w - 1, y + h - 1), radius=radius,
            outline=(*_rgb(ly["border_color"]), 255), width=bw,
        )
        canvas.alpha_composite(border)


def _wrap(text: str, font: ImageFont.FreeTypeFont, max_px: int | None, stroke: int) -> list[str]:
    """`max_px` 폭 안에 들어가도록 줄바꿈. 공백 우선, 긴 단어는 글자 단위로 자른다."""
    lines: list[str] = []
    for para in text.split("\n"):
        if max_px is None:
            lines.append(para)
            continue

        def width(s: str) -> float:
            return font.getlength(s) + stroke * 2

        cur = ""
        for word in para.split(" "):
            cand = word if not cur else f"{cur} {word}"
            if width(cand) <= max_px:
                cur = cand
                continue
            if cur:
                lines.append(cur)
                cur = ""
            # 단어 하나가 폭을 넘으면 글자 단위로 자른다(한국어 긴 어절 대비).
            piece = ""
            for ch in word:
                if width(piece + ch) <= max_px or not piece:
                    piece += ch
                else:
                    lines.append(piece)
                    piece = ch
            cur = piece
        lines.append(cur)
    return lines


def _draw_text(canvas: Image.Image, ly: dict) -> None:
    px = round(ly["size"] * HEIGHT)
    font = _load_font(ly["font"], px)
    stroke = round(ly["stroke_width"] * HEIGHT)
    max_px = round(ly["max_width"] * WIDTH) if ly["max_width"] else None
    lines = _wrap(ly["text"], font, max_px, stroke)
    if not lines:
        return

    ascent, descent = font.getmetrics()
    line_h = round((ascent + descent) * ly["line_spacing"])
    widths = [font.getlength(s) + stroke * 2 for s in lines]
    block_w = max(widths) if widths else 0
    block_h = line_h * (len(lines) - 1) + ascent + descent + stroke * 2

    ax = ly["x"] * WIDTH
    top = round(ly["y"] * HEIGHT)
    if ly["align"] == "left":
        block_left = ax
    elif ly["align"] == "center":
        block_left = ax - block_w / 2
    else:
        block_left = ax - block_w

    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    if ly["bg_color"]:
        pad = round(ly["bg_padding"] * HEIGHT)
        d.rounded_rectangle(
            (round(block_left) - pad, top - pad, round(block_left + block_w) + pad, top + block_h + pad),
            radius=max(0, pad // 2),
            fill=(*_rgb(ly["bg_color"]), round(255 * ly["bg_opacity"])),
        )

    def line_x(i: int) -> float:
        if ly["align"] == "left":
            return block_left
        if ly["align"] == "center":
            return block_left + (block_w - widths[i]) / 2
        return block_left + block_w - widths[i]

    if ly["shadow_color"]:
        off = max(1, round(ly["shadow_offset"] * HEIGHT))
        for i, s in enumerate(lines):
            d.text((line_x(i) + stroke + off, top + stroke + i * line_h + off), s, font=font,
                   fill=(*_rgb(ly["shadow_color"]), 200),
                   stroke_width=stroke, stroke_fill=(*_rgb(ly["shadow_color"]), 200))
    for i, s in enumerate(lines):
        d.text((line_x(i) + stroke, top + stroke + i * line_h), s, font=font,
               fill=(*_rgb(ly["color"]), 255),
               stroke_width=stroke, stroke_fill=(*_rgb(ly["stroke_color"]), 255))

    if ly["opacity"] < 1:
        layer.putalpha(layer.getchannel("A").point(lambda v: round(v * ly["opacity"])))
    canvas.alpha_composite(layer)


def _draw_background(canvas: Image.Image, bg: dict, resolve: SourceResolver, warnings: list[str]) -> None:
    if not bg["source"]:
        return
    try:
        img = _open_source(bg["source"], resolve)
    except Exception as e:  # 배경 실패는 바탕색으로 폴백, 경고만 남긴다
        warnings.append(f"background.source 를 열 수 없어 바탕색을 씁니다: {e}")
        return
    if bg["blur"] > 0:
        img = img.convert("RGB").filter(ImageFilter.GaussianBlur(bg["blur"]))
    fitted = _fit_image(img, WIDTH, HEIGHT, bg["fit"], bg["focus_x"], bg["focus_y"])
    canvas.alpha_composite(fitted)
    if bg["darken"] > 0:
        canvas.alpha_composite(Image.new("RGBA", canvas.size, (0, 0, 0, round(255 * bg["darken"]))))


def _save_png_limited(img: Image.Image, out_path: Path) -> tuple[int, bool]:
    """PNG 로 저장하되 2MB 를 넘으면 256색 팔레트로 줄여 다시 저장한다."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".tmp.png")
    rgb = img.convert("RGB")
    rgb.save(tmp, format="PNG", optimize=True)
    quantized = False
    if tmp.stat().st_size > MAX_BYTES:
        rgb.quantize(colors=256, dither=Image.Dither.FLOYDSTEINBERG).save(tmp, format="PNG", optimize=True)
        quantized = True
    size = tmp.stat().st_size
    if size > MAX_BYTES:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"PNG 가 {size} bytes 로 2MB 를 넘습니다")
    os.replace(tmp, out_path)
    return size, quantized


def render_thumbnail(layout: Any, out_path: Path, resolve: SourceResolver) -> dict[str, Any]:
    """레이아웃을 그려 `out_path` 에 PNG 로 저장한다.

    Args:
        layout: 레이아웃 JSON (검증 전이어도 된다).
        out_path: 결과 PNG 경로. 원자적으로 교체된다.
        resolve: "frame:<id>" / "footage:<name>" → 실제 이미지 경로. 못 찾으면 예외.

    Returns:
        {"width","height","size_bytes","quantized","warnings"}

    Raises:
        LayoutError: 스키마 위반. 그 외 이미지 로드 실패 등은 그대로 전파.
    """
    norm = validate_layout(layout)
    warnings = text_warnings(norm)
    bg = norm["background"]
    canvas = Image.new("RGBA", (WIDTH, HEIGHT), (*_rgb(bg["color"]), 255))
    _draw_background(canvas, bg, resolve, warnings)
    for i, ly in enumerate(norm["layers"]):
        t = ly["type"]
        try:
            if t == "rect":
                _draw_rect(canvas, ly)
            elif t == "gradient":
                _draw_gradient(canvas, ly)
            elif t == "image":
                _draw_image(canvas, ly, resolve)
            elif t == "text":
                _draw_text(canvas, ly)
        except LayoutError:
            raise
        except Exception as e:
            raise RuntimeError(f"layers[{i}]({t}) 그리기 실패: {e}") from e
    size, quantized = _save_png_limited(canvas, out_path)
    return {"width": WIDTH, "height": HEIGHT, "size_bytes": size, "quantized": quantized, "warnings": warnings}
