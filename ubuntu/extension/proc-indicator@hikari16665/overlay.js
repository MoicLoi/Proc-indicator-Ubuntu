/* 主 actor：挂在 Main.uiGroup 上（不是窗口），所以天然置顶、不抢焦点、点击穿透。
 *
 * 布局：贴主显示器工作区右下角，自底向上堆叠；
 * 动画：translation_x 滑入/滑出 + opacity 渐隐 + y 补位；
 * 悬停：global.get_pointer() + 命中测试（用卡片“原位”，防抖），33ms 低频定时器。
 */
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Card} from './card.js';

export const DEFAULT_STYLE = {
    card_w: 340,
    card_h: 56,
    gap: 10,
    radius: 6,
    glow: 14,
    glow_strength: 1.0,
    bg_opacity: 0.78,
    fill: 1.0,
    icon_size: 32,
    font: 'Noto Sans CJK SC',
    title_pt: 10.5,
    detail_pt: 8.5,
    margin_right: 10,
    margin_bottom: 10,
    monitor: -1,
    colors: {
        create: [0, 0.898, 1],
        exit: [1, 0.549, 0.102],
        exec: [0.839, 0.361, 1],
        merged: [0.49, 0.549, 1],
    },
    behavior: {
        timeout: 6.0,
        slide_in: 0.45,
        slide_out: 0.45,
        slide_delay: 0.08,
        move: 0.25,
        fade_out: 0.8,
        max_cards: 5,
        hover_avoid: true,
        hover_shift: 260,
        hover_duration: 0.22,
    },
};

const HOVER_INTERVAL_MS = 33;

function num(value, fallback) {
    const v = Number(value);
    return Number.isFinite(v) ? v : fallback;
}

/** 给 ApplyStyle 载荷补齐默认值，并算出 Cairo 需要的 pad（发光留白）。 */
export function normalizeStyle(input) {
    const s = {...DEFAULT_STYLE, ...(input || {})};
    s.colors = {...DEFAULT_STYLE.colors, ...((input && input.colors) || {})};
    s.behavior = {...DEFAULT_STYLE.behavior, ...((input && input.behavior) || {})};

    s.card_w = Math.max(40, num(s.card_w, DEFAULT_STYLE.card_w));
    s.card_h = Math.max(20, num(s.card_h, DEFAULT_STYLE.card_h));
    s.gap = Math.max(0, num(s.gap, DEFAULT_STYLE.gap));
    s.radius = Math.max(0, num(s.radius, DEFAULT_STYLE.radius));
    s.glow = Math.max(0, num(s.glow, DEFAULT_STYLE.glow));
    s.glow_strength = Math.max(0, num(s.glow_strength, 1));
    s.bg_opacity = Math.max(0, Math.min(1, num(s.bg_opacity, 0.78)));
    s.fill = Math.max(0, num(s.fill, 1));
    s.icon_size = Math.max(8, num(s.icon_size, 32));
    s.title_pt = Math.max(4, num(s.title_pt, 10.5));
    s.detail_pt = Math.max(4, num(s.detail_pt, 8.5));
    s.margin_right = Math.max(0, num(s.margin_right, 10));
    s.margin_bottom = Math.max(0, num(s.margin_bottom, 10));
    s.monitor = Number.isFinite(Number(s.monitor)) ? Number(s.monitor) : -1;
    s.pad = Math.ceil(s.glow) + 3;

    const b = s.behavior;
    b.timeout = Math.max(0.5, num(b.timeout, 6));
    b.slide_in = Math.max(0.01, num(b.slide_in, 0.45));
    b.slide_out = Math.max(0.01, num(b.slide_out, 0.45));
    b.slide_delay = Math.max(0, num(b.slide_delay, 0.08));
    b.move = Math.max(0.01, num(b.move, 0.25));
    b.fade_out = Math.max(0.05, num(b.fade_out, 0.8));
    b.max_cards = Math.max(1, Math.round(num(b.max_cards, 5)));
    b.hover_shift = Math.max(0, num(b.hover_shift, 260));
    b.hover_duration = Math.max(0.01, num(b.hover_duration, 0.22));
    b.hover_avoid = b.hover_avoid !== false;
    return s;
}

function animationsEnabled() {
    try {
        return St.Settings.get().enable_animations !== false;
    } catch (e) {
        return true;
    }
}

export class Overlay {
    constructor(style) {
        this._style = normalizeStyle(style);
        this._cards = [];
        this._hoverTimer = 0;
        this._destroyed = false;
        this._rootW = 1;
        this._rootH = 1;

        this._root = new St.Widget({
            name: 'proc-indicator-overlay',
            style_class: 'proc-indicator-overlay',
            reactive: false,
            can_focus: false,
            clip_to_allocation: true,
            width: 1,
            height: 1,
        });
        this._root.connect('destroy', () => {
            // shell 关机时会直接销毁 actor（不一定先调用 disable()）：
            // 立刻停掉低频定时器，别再去访问已 dispose 的对象。
            this._root = null;
            this._killHoverTimer();
        });
        Main.uiGroup.add_child(this._root);
        Main.uiGroup.set_child_above_sibling(this._root, null);

        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._updateGeometry();
            this._relayout();
        });
        this._workareasId = global.display.connect('workareas-changed', () => {
            this._updateGeometry();
            this._relayout();
        });

        // 注销/关机时 shell 可能先销毁 actor 再调用 disable()，先停掉低频定时器，
        // 避免对着已 dispose 的对象取属性。
        this._shutdownId = global.connect('shutdown', () => this._killHoverTimer());

        this._theme = St.ThemeContext.get_for_stage(global.stage);
        this._scaleId = this._theme.connect('notify::scale-factor', () => {
            this._updateGeometry();
            for (const c of this._cards)
                c.repaint();
            this._relayout();
        });

        this._updateGeometry();
    }

    /* ---------------- 几何 / 显示器 ---------------- */

    _monitorIndex() {
        const monitors = Main.layoutManager.monitors || [];
        const idx = this._style.monitor;
        if (idx >= 0 && idx < monitors.length)
            return idx;
        if (Main.layoutManager.primaryIndex >= 0)
            return Main.layoutManager.primaryIndex;
        return monitors.length ? monitors[0].index : 0;
    }

    _workArea() {
        const index = this._monitorIndex();
        try {
            return Main.layoutManager.getWorkAreaForMonitor(index);
        } catch (e) {
            return Main.layoutManager.primaryMonitor;
        }
    }

    _updateGeometry() {
        if (this._destroyed || !this._root)
            return;
        const wa = this._workArea();
        if (!wa)
            return;
        const s = this._style;
        const rootW = Math.ceil(2 * s.pad + s.card_w + Math.max(s.pad, s.margin_right));
        const rootH = Math.max(1, Math.floor(wa.height));
        this._rootW = rootW;
        this._rootH = rootH;
        const x = Math.max(wa.x, wa.x + wa.width - rootW);
        this._root.set_position(x, wa.y);
        this._root.set_size(rootW, rootH);
        console.debug(`proc-indicator: 工作区 ${wa.width}x${wa.height}+${wa.x}+${wa.y}，` +
            `浮层 ${rootW}x${rootH} @ ${x},${wa.y}`);
    }

    _capacity() {
        const s = this._style;
        const h = this._rootH || 600;
        const fit = Math.floor((h - s.pad - Math.max(s.pad, s.margin_bottom) + s.gap)
            / (s.card_h + s.gap));
        return Math.max(1, Math.min(s.behavior.max_cards, fit));
    }

    /** 第 k 张（0 = 最新/最底部）卡片的 surface 左上角 y。 */
    _targetY(k) {
        const s = this._style;
        return this._rootH - Math.max(s.pad, s.margin_bottom) - s.card_h
            - k * (s.card_h + s.gap) - s.pad;
    }

    /* ---------------- 卡片生命周期 ---------------- */

    pushCard(payload) {
        if (this._destroyed || !this._root || !payload || typeof payload !== 'object')
            return;

        const style = this._style;
        const cap = this._capacity();
        const stack = this._cards.filter(c => !c.leaving);
        const overflow = stack.length + 1 - cap;
        for (let i = 0; i < overflow && i < stack.length; i++)
            this._fadeOut(stack[i], Math.min(style.behavior.fade_out, 0.35));

        const card = new Card(payload, style);
        card.actor.set_position(0, this._targetY(0));
        card._placed = true;
        card.actor.opacity = Math.round(0.35 * 255);
        card.actor.translation_x = this._rootW;
        this._cards.push(card);
        this._root.add_child(card.actor);
        this._root.set_child_above_sibling(card.actor, null);
        card.layoutText();   // 挂到 stage 之后才能量字体高度

        this._relayout();
        this._animateIn(card);
        this._startTimer(card);
        this._ensureHoverTimer();
    }

    _animateIn(card) {
        const b = this._style.behavior;
        if (!animationsEnabled()) {
            card.actor.opacity = 255;
            card.actor.translation_x = 0;
            return;
        }
        const delay = Math.round(b.slide_delay * 1000);
        card.actor.ease({
            translation_x: 0,
            duration: Math.max(1, Math.round(b.slide_in * 1000)),
            delay,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        card.actor.ease({
            opacity: 255,
            duration: Math.max(1, Math.round(b.slide_in * 0.6 * 1000)),
            delay,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _startTimer(card) {
        const ms = Math.max(1, Math.round(this._style.behavior.timeout * 1000));
        card.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            card.timerId = 0;
            this._expire(card);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** 正常到时：向右滑出（不是渐隐）。 */
    _expire(card) {
        if (this._destroyed || card.leaving)
            return;
        card.leaving = true;
        card.hovered = false;
        this._relayout();
        if (!animationsEnabled()) {
            this._remove(card);
            return;
        }
        card.actor.ease({
            translation_x: this._rootW,
            duration: Math.max(1, Math.round(this._style.behavior.slide_out * 1000)),
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onComplete: () => this._remove(card),
        });
    }

    /** 超过上限：最旧的渐隐（不是滑出，见 window.py 的注释）。 */
    _fadeOut(card, seconds) {
        if (card.leaving)
            return;
        card.leaving = true;
        card.hovered = false;
        if (card.timerId) {
            GLib.source_remove(card.timerId);
            card.timerId = 0;
        }
        if (!animationsEnabled()) {
            this._remove(card);
            return;
        }
        card.actor.ease({
            opacity: 0,
            duration: Math.max(1, Math.round(seconds * 1000)),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => this._remove(card),
        });
    }

    _remove(card) {
        const i = this._cards.indexOf(card);
        if (i >= 0)
            this._cards.splice(i, 1);
        // onComplete 可能在 destroy() 之后才到
        if (!this._destroyed)
            card.destroy();
        this._relayout();
        if (!this._cards.length)
            this._stopHoverTimer();
    }

    _relayout() {
        if (this._destroyed || !this._root)
            return;
        const stack = this._cards.filter(c => !c.leaving);
        const n = stack.length;
        const anim = animationsEnabled();
        for (let i = 0; i < n; i++) {
            const card = stack[i];
            const target = this._targetY(n - 1 - i);
            if (!card._placed) {
                card.actor.set_position(0, target);
                card._placed = true;
            } else if (Math.abs(card.actor.y - target) > 0.5) {
                if (anim) {
                    card.actor.ease({
                        y: target,
                        duration: Math.max(1, Math.round(this._style.behavior.move * 1000)),
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                } else {
                    card.actor.y = target;
                }
            }
        }
    }

    /* ---------------- 悬停避让 ---------------- */

    _hoverEnabled() {
        return this._style.behavior.hover_avoid && animationsEnabled()
            && this._cards.some(c => !c.leaving);
    }

    _ensureHoverTimer() {
        if (!this._hoverEnabled()) {
            this._stopHoverTimer();
            return;
        }
        if (this._hoverTimer)
            return;
        this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_INTERVAL_MS, () => {
            this._updateHover();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _killHoverTimer() {
        if (this._hoverTimer) {
            GLib.source_remove(this._hoverTimer);
            this._hoverTimer = 0;
        }
    }

    _stopHoverTimer() {
        this._killHoverTimer();
        for (const card of this._cards) {
            if (card.hovered) {
                card.hovered = false;
                if (card.actor)
                    card.actor.translation_x = 0;
            }
        }
    }

    _updateHover() {
        if (this._destroyed || !this._root)
            return;
        const [px, py] = global.get_pointer();
        const s = this._style;
        const rx = this._root.x;
        const ry = this._root.y;
        for (const card of this._cards) {
            if (card.leaving || !card.actor)
                continue;
            // 命中测试用卡片“原位”（不含 translation_x 的避让偏移）：卡片让开后
            // 光标仍在原位时保持让开，不会来回抖（对应 window.py:258 的注释）。
            const x0 = rx + card.actor.x + s.pad;
            const y0 = ry + card.actor.y + s.pad;
            const hit = px >= x0 && px <= x0 + s.card_w
                && py >= y0 && py <= y0 + s.card_h;
            if (hit === card.hovered)
                continue;
            card.hovered = hit;
            const shift = hit ? s.behavior.hover_shift : 0;
            card.actor.ease({
                translation_x: shift,
                duration: Math.max(1, Math.round(s.behavior.hover_duration * 1000)),
                mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            });
        }
    }

    /* ---------------- 样式 / 销毁 ---------------- */

    applyStyle(style) {
        if (this._destroyed)
            return;
        this._style = normalizeStyle(style);
        this._updateGeometry();
        for (const card of this._cards)
            card.repaint();
        this._relayout();
        if (this._hoverEnabled())
            this._ensureHoverTimer();
        else
            this._stopHoverTimer();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._stopHoverTimer();
        if (this._shutdownId) {
            try {
                global.disconnect(this._shutdownId);
            } catch (e) {
                // ignore
            }
            this._shutdownId = 0;
        }

        if (this._monitorsId) {
            try {
                Main.layoutManager.disconnect(this._monitorsId);
            } catch (e) {
                // 已经断开就忽略
            }
            this._monitorsId = 0;
        }
        if (this._workareasId) {
            try {
                global.display.disconnect(this._workareasId);
            } catch (e) {
                // ignore
            }
            this._workareasId = 0;
        }
        if (this._theme && this._scaleId) {
            try {
                this._theme.disconnect(this._scaleId);
            } catch (e) {
                // ignore
            }
            this._scaleId = 0;
        }

        for (const card of this._cards)
            card.destroy();
        this._cards = [];
        if (this._root) {
            this._root.destroy();
            this._root = null;
        }
    }
}
