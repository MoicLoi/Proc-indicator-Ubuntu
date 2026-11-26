#!/usr/bin/env python3
"""把上游 render.py 与扩展的 card-draw.js 各画一张卡片背景，做像素对比。

这是交接文档 §7 F5-F8 提到的“截图对比”关卡的离线版本：
两边都只画背景（空文字、无图标），所以任何差异都来自绘制逻辑本身。

用法：
    python3 tools/visual-check/compare.py [--scale 2] [--keep]

退出码 0 表示差异在容差内；1 表示超差或文件缺失。
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import cairo  # noqa: E402

from proc_indicator import config as cfgmod  # noqa: E402
from proc_indicator import render  # noqa: E402

COLOR = (0.0, 0.898, 1.0)   # create 青色
TOLERANT_CHANNEL = 3        # 单个通道允许的绝对误差
MAX_MEAN = 0.6              # 全图平均误差上限


class _Rect:
    """Pango 矩形替身：只需要 height。"""

    def __init__(self):
        self.x = self.y = self.width = self.height = 0


class _Layout:
    """Pango layout 替身：本对比只比背景，文字一律不画。"""

    def set_font_description(self, *a):
        pass

    def set_width(self, *a):
        pass

    def set_ellipsize(self, *a):
        pass

    def set_single_paragraph_mode(self, *a):
        pass

    def set_markup(self, *a):
        pass

    def set_text(self, *a):
        pass

    def get_pixel_extents(self):
        return (_Rect(), _Rect())


class _PangoCairo:
    @staticmethod
    def create_layout(cr):
        return _Layout()

    @staticmethod
    def layout_path(cr, layout):
        pass

    @staticmethod
    def show_layout(cr, layout):
        pass


def _hex(color) -> str:
    return "#%02x%02x%02x" % tuple(int(round(c * 255)) for c in color)


def render_python(path: Path, scale: int) -> tuple[int, int]:
    raw = cfgmod.load_defaults()
    raw.setdefault("colors", {})["create"] = _hex(COLOR)
    style = render.Style(cfgmod.Config(raw))
    # 不画任何文字：Pango 替身 + 空名字（本机没装 python3-gi-cairo 时也能跑）
    render.PangoCairo = _PangoCairo()
    render.LABELS = {k: "" for k in render.LABELS}
    surf = render.render_card(style, "create", "", "", None, scale)
    surf.write_to_png(str(path))
    return surf.get_width(), surf.get_height()


def render_js(path: Path, scale: int) -> tuple[int, int]:
    gjs = ["gjs", "-m", str(ROOT / "tools/visual-check/render.js"),
           str(path), str(COLOR[0]), str(COLOR[1]), str(COLOR[2]), str(scale)]
    subprocess.run(gjs, check=True)
    surf = cairo.ImageSurface.create_from_png(str(path))
    return surf.get_width(), surf.get_height()


def _pixels(path: Path):
    surf = cairo.ImageSurface.create_from_png(str(path))
    return surf, bytes(surf.get_data())


def _compose(py_png: Path, js_png: Path, out: Path):
    a = cairo.ImageSurface.create_from_png(str(py_png))
    b = cairo.ImageSurface.create_from_png(str(js_png))
    gap = 24
    w = a.get_width() + gap + b.get_width()
    h = max(a.get_height(), b.get_height())
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, w, h)
    cr = cairo.Context(surf)
    cr.set_source_rgba(0.07, 0.08, 0.10, 1.0)
    cr.paint()
    cr.set_source_surface(a, 0, 0)
    cr.paint()
    cr.set_source_surface(b, a.get_width() + gap, 0)
    cr.paint()
    surf.write_to_png(str(out))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=int, default=2)
    ap.add_argument("--keep", action="store_true",
                    help="保留中间产物（默认写到临时目录后删除）")
    ap.add_argument("--out", type=Path, default=ROOT / "docs/card-preview.png")
    args = ap.parse_args()

    tmp = Path(tempfile.mkdtemp(prefix="proc-indicator-visual-"))
    py_png, js_png = tmp / "upstream.png", tmp / "extension.png"

    py_size = render_python(py_png, args.scale)
    js_size = render_js(js_png, args.scale)
    if py_size != js_size:
        print(f"尺寸不一致：render.py={py_size} card-draw.js={js_size}", file=sys.stderr)
        return 1

    _, py_data = _pixels(py_png)
    _, js_data = _pixels(js_png)
    if len(py_data) != len(js_data):
        print("缓冲区长度不一致", file=sys.stderr)
        return 1

    total = diff = over = 0
    worst = 0
    for i in range(0, len(py_data), 4):
        # ARGB32 在本机是小端 BGRA；四个通道都算
        d = max(abs(py_data[i + k] - js_data[i + k]) for k in range(4))
        total += 1
        worst = max(worst, d)
        if d:
            diff += 1
        if d > TOLERANT_CHANNEL:
            over += 1

    mean = sum(abs(py_data[i] - js_data[i]) for i in range(len(py_data))) / len(py_data)
    pct = 100.0 * over / total
    print(f"尺寸 {py_size[0]}x{py_size[1]} @ {args.scale}x，像素 {total}")
    print(f"有差异像素 {diff}（{100.0 * diff / total:.3f}%），"
          f"超过 {TOLERANT_CHANNEL}/255 的 {over}（{pct:.3f}%），最大通道差 {worst}")
    print(f"全通道平均误差 {mean:.4f}/255")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    _compose(py_png, js_png, args.out)
    print(f"并排预览已写入 {args.out}（左=render.py，右=card-draw.js）")

    if not args.keep:
        for p in tmp.iterdir():
            p.unlink()
        tmp.rmdir()

    ok = pct <= 1.0 and mean <= MAX_MEAN
    print("结果：", "通过" if ok else "超差")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
