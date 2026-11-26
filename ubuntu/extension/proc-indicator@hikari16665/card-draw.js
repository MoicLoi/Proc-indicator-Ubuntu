/* 纯 Cairo 卡片背景绘制（不依赖 St / Clutter）。
 *
 * 这是 proc_indicator/render.py 的逐行移植，也是唯一视觉规格：
 * 改视觉先改这里和 render.py，再跑 tools/visual-check 对比。
 *
 * 坐标是“逻辑像素”；调用方负责把上下文缩放到设备像素。
 */
import Cairo from 'gi://cairo';

const WHITE = [1, 1, 1];

export function mix(a, b, k) {
    return [a[0] + (b[0] - a[0]) * k,
        a[1] + (b[1] - a[1]) * k,
        a[2] + (b[2] - a[2]) * k];
}

function rgbToHls([r, g, b]) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;

    if (max === min)
        return [0, l, 0];

    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r)
        h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g)
        h = (b - r) / d + 2;
    else
        h = (r - g) / d + 4;
    return [h / 6, l, s];
}

function hueToRgb(m1, m2, h) {
    h = ((h % 1) + 1) % 1;
    if (h * 6 < 1)
        return m1 + (m2 - m1) * h * 6;
    if (h * 2 < 1)
        return m2;
    if (h * 3 < 2)
        return m1 + (m2 - m1) * (2 / 3 - h) * 6;
    return m1;
}

function hlsToRgb([h, l, s]) {
    if (s === 0)
        return [l, l, l];
    const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
    const m1 = 2 * l - m2;
    return [hueToRgb(m1, m2, h + 1 / 3),
        hueToRgb(m1, m2, h),
        hueToRgb(m1, m2, h - 1 / 3)];
}

/** 参考视频里填充是渐变的（橙→黄、青→蓝绿），把主色转一点色相得到第二色。 */
export function shiftHue(color) {
    const [h, l, s] = rgbToHls(color);
    const h2 = h >= 0.40 && h <= 0.70 ? (h - 0.06 + 1) % 1 : (h + 0.045) % 1;
    return hlsToRgb([h2, Math.min(0.66, Math.max(l, 0.55) + 0.06), Math.min(1, s + 0.1)]);
}

export function hexColor(color) {
    return '#' + color.map(c => {
        const v = Math.max(0, Math.min(255, Math.round(c * 255)));
        return v.toString(16).padStart(2, '0');
    }).join('');
}

export function roundedRect(cr, x, y, w, h, radius) {
    const r = Math.min(radius, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

/** 霓虹外发光：只画在卡片外侧（偶奇裁剪），多层描边叠加出平滑衰减，最后加一圈贴边光。 */
export function drawGlow(cr, style, x, y, w, h, color) {
    const {glow, glow_strength: strength, pad, radius} = style;
    if (glow <= 0 || strength <= 0)
        return;

    cr.save();
    cr.setFillRule(Cairo.FillRule.EVEN_ODD);
    cr.rectangle(x - pad, y - pad, w + 2 * pad, h + 2 * pad);
    roundedRect(cr, x, y, w, h, radius);
    cr.clip();

    const [r, g, b] = color;
    const steps = Math.max(4, Math.round(glow));
    for (let i = steps; i >= 1; i--) {
        const d = glow * i / steps;
        // 每层透明度：越靠近边越亮（叠加后近似高斯衰减）
        const k = 1 - i / (steps + 1);
        const alpha = Math.min(1, 0.06 * strength * (0.35 + 2.6 * k * k));
        cr.setSourceRGBA(r, g, b, alpha);
        cr.setLineWidth(2 * d);
        roundedRect(cr, x, y, w, h, radius);
        cr.stroke();
    }
    // 贴边高亮光圈（霓虹灯管的“芯”）
    for (const [lw, al] of [[8, 0.22], [5, 0.40], [3, 0.70], [1.6, 0.95]]) {
        cr.setSourceRGBA(r, g, b, Math.min(1, al * strength));
        cr.setLineWidth(lw);
        roundedRect(cr, x, y, w, h, radius);
        cr.stroke();
    }
    cr.restore();
}

/** 画面卡片背景（不含图标和文字）。 */
export function drawCardBackground(cr, style, color) {
    const W = style.card_w;
    const H = style.card_h;
    const x = style.pad;
    const y = style.pad;
    const {radius, bg_opacity: o, fill: f} = style;
    const c2 = shiftHue(color);

    drawGlow(cr, style, x, y, W, H, color);

    // 深色半透明“毛玻璃”底
    roundedRect(cr, x, y, W, H, radius);
    cr.save();
    cr.clip();

    const bg = new Cairo.LinearGradient(0, y, 0, y + H);
    bg.addColorStopRGBA(0, 0.10, 0.12, 0.17, o);
    bg.addColorStopRGBA(1, 0.04, 0.05, 0.08, Math.min(1, o + 0.06));
    cr.setSource(bg);
    cr.paint();

    // 1) 整张卡片的彩色光晕填充：左边最亮，向右过渡到第二色并减弱
    const fill = new Cairo.LinearGradient(x, 0, x + W, 0);
    fill.addColorStopRGBA(0.00, color[0], color[1], color[2], Math.min(1, 0.72 * f));
    const mid = mix(color, c2, 0.6);
    fill.addColorStopRGBA(0.45, mid[0], mid[1], mid[2], Math.min(1, 0.56 * f));
    fill.addColorStopRGBA(1.00, c2[0], c2[1], c2[2], Math.min(1, 0.52 * f));
    cr.setSource(fill);
    cr.paint();

    // 2) 左侧辉光“光斑”
    const bloomX = x + W * 0.12;
    const bloomY = y + H * 0.5;
    const bloomR = W * 0.55;
    const bloom = new Cairo.RadialGradient(bloomX, bloomY, 0, bloomX, bloomY, bloomR);
    const bright = mix(color, WHITE, 0.35);
    bloom.addColorStopRGBA(0, bright[0], bright[1], bright[2], Math.min(1, 0.30 * f));
    bloom.addColorStopRGBA(1, color[0], color[1], color[2], 0);
    cr.setSource(bloom);
    cr.paint();

    // 3) 文字区域稍微压暗，保证白字清晰
    const tx0 = x + 12 + style.icon_size;
    const shade = new Cairo.LinearGradient(tx0 - 10, 0, tx0 + 40, 0);
    shade.addColorStopRGBA(0, 0, 0, 0, 0);
    shade.addColorStopRGBA(1, 0, 0, 0, 0.16);
    cr.setSource(shade);
    cr.rectangle(tx0 - 10, y, x + W - tx0 + 10, H);
    cr.fill();

    // 4) 顶部高光（玻璃感）
    const sheen = new Cairo.LinearGradient(0, y, 0, y + H * 0.5);
    sheen.addColorStopRGBA(0, 1, 1, 1, 0.16);
    sheen.addColorStopRGBA(1, 1, 1, 1, 0);
    cr.setSource(sheen);
    cr.rectangle(x, y, W, H * 0.5);
    cr.fill();

    // 5) 从边缘向内的光晕
    const inner = mix(color, WHITE, 0.15);
    for (const [lw, al] of [[22, 0.10], [14, 0.14], [8, 0.20], [4, 0.32]]) {
        cr.setSourceRGBA(inner[0], inner[1], inner[2], Math.min(1, al * f));
        cr.setLineWidth(lw);
        roundedRect(cr, x, y, W, H, radius);
        cr.stroke();
    }

    // 左侧主题色细条
    cr.setSourceRGBA(color[0], color[1], color[2], 0.95);
    cr.rectangle(x, y + 6, 2.5, H - 12);
    cr.fill();
    cr.restore();

    // 1px 细边（主题色偏白）
    const edge = mix(color, WHITE, 0.45);
    roundedRect(cr, x + 0.5, y + 0.5, W - 1, H - 1, radius);
    cr.setSourceRGBA(edge[0], edge[1], edge[2], 0.95);
    cr.setLineWidth(1);
    cr.stroke();
}
