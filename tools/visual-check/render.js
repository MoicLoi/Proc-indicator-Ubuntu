#!/usr/bin/env gjs -m
/* 用扩展的 card-draw.js 离屏渲染一张卡片背景（不含图标/文字），输出 PNG。
 *
 * 用法：gjs -m tools/visual-check/render.js OUT.png R G B [SCALE]
 * 供 tools/visual-check/compare.py 与上游 render.py 做像素对比。
 */
import Cairo from 'gi://cairo';
import system from 'system';

import {drawCardBackground} from '../../ubuntu/extension/proc-indicator@hikari16665/card-draw.js';

const argv = system.programArgs;
const out = argv[0];
const r = Number(argv[1] ?? 0);
const g = Number(argv[2] ?? 0.898);
const b = Number(argv[3] ?? 1);
const scale = Number(argv[4] ?? 2);

if (!out) {
    printerr('usage: render.js OUT.png R G B [SCALE]');
    system.exit(2);
}

// 与 data/default-config.toml 的默认值一致
const style = {
    card_w: 340,
    card_h: 56,
    radius: 6,
    glow: 14,
    glow_strength: 1.0,
    bg_opacity: 0.78,
    fill: 1.0,
    icon_size: 32,
    pad: 14 + 3,
};

const sw = Math.round((style.card_w + 2 * style.pad) * scale);
const sh = Math.round((style.card_h + 2 * style.pad) * scale);
const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, sw, sh);
const cr = new Cairo.Context(surf);
cr.setOperator(Cairo.Operator.SOURCE);
cr.setSourceRGBA(0, 0, 0, 0);
cr.paint();
cr.setOperator(Cairo.Operator.OVER);
cr.scale(scale, scale);
drawCardBackground(cr, style, [r, g, b]);
surf.flush();
surf.writeToPNG(out);
