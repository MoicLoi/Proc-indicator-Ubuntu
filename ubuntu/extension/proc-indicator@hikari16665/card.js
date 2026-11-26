/* 单张卡片：card-draw.js 画外发光/底色/渐变/高光，St.Icon 画图标，St.Label 画两行文字。
 *
 * 绘制顺序逐条照抄上游 proc_indicator/render.py（唯一视觉规格）：
 *   1. draw_glow：30 层描边 + 4 层贴边光圈
 *   2. 深色底 + 渐变
 *   3. 主题色填充（左亮右暗、色相偏移）
 *   4. 左侧径向光斑
 *   5. 文字区压暗 / 顶部高光 / 内发光 / 左侧细条
 *   6. 图标（改用 St.Icon，避免跨进程传位图）
 *   7. 两行文字（改用 St.Label，字体跟随 shell 与分数缩放）
 *
 * 性能约定：DrawingArea 只在创建和缩放变化时重绘一次；动画只改
 * translation_x / opacity / y，禁止每帧 queue_repaint()。
 */
import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {drawCardBackground, hexColor, mix} from './card-draw.js';

const LABELS = {
    create: '创建',
    exit: '退出',
    exec: '执行',
    merged: '合并',
};

const FALLBACK_ICON = 'application-x-executable';
const TITLE_WHITE = [1, 1, 1];
const DETAIL_COLOR = '#e0e6f0';

export class Card {
    /**
     * @param {object} payload PushCard 载荷（§4.2）
     * @param {object} style ApplyStyle 载荷（已补 pad）
     */
    constructor(payload, style) {
        this.payload = payload;
        this.style = style;
        this.kind = typeof payload.kind === 'string' ? payload.kind : 'create';
        const c = Array.isArray(payload.color) && payload.color.length >= 3
            ? payload.color.slice(0, 3).map(Number)
            : [0, 0.898, 1];
        this.color = c.some(Number.isNaN) ? [0, 0.898, 1] : c;

        this.surfaceW = Math.ceil(style.card_w + 2 * style.pad);
        this.surfaceH = Math.ceil(style.card_h + 2 * style.pad);

        this.leaving = false;
        this.hovered = false;
        this.timerId = 0;

        this.actor = new Clutter.Actor({
            reactive: false,
            width: this.surfaceW,
            height: this.surfaceH,
        });
        this.actor.name = 'proc-indicator-card';

        this._build();
    }

    _build() {
        const style = this.style;
        const p = style.pad;

        this.area = new St.DrawingArea({
            x: 0,
            y: 0,
            width: this.surfaceW,
            height: this.surfaceH,
            reactive: false,
        });
        this.area.connect('repaint', () => this._repaint());
        this.area.connect('notify::mapped', () => {
            if (this.area.mapped)
                this.area.queue_repaint();
        });
        this.actor.add_child(this.area);

        this.icon = new St.Icon({
            icon_size: Math.round(style.icon_size),
            fallback_icon_name: FALLBACK_ICON,
            reactive: false,
        });
        const name = String(this.payload.icon_name || '');
        const path = String(this.payload.icon_path || '');
        if (path) {
            try {
                this.icon.gicon = Gio.FileIcon.new(Gio.File.new_for_path(path));
            } catch (e) {
                logError(e, 'proc-indicator: 无法加载图标路径 ' + path);
            }
        } else if (name) {
            this.icon.icon_name = name;
        } else {
            this.icon.icon_name = FALLBACK_ICON;
        }
        this.icon.set_position(Math.round(p + 12),
            Math.round(p + (style.card_h - style.icon_size) / 2));
        this.actor.add_child(this.icon);

        const textX = p + 12 + style.icon_size + 11;
        const textW = Math.max(10, style.card_w - 10 - (12 + style.icon_size + 11));

        this._title = new St.Label({
            style_class: 'proc-indicator-title',
            reactive: false,
        });
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._title.clutter_text.line_wrap = false;
        this._title.set_width(textW);

        this._detail = new St.Label({
            style_class: 'proc-indicator-detail',
            reactive: false,
        });
        this._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._detail.clutter_text.line_wrap = false;
        this._detail.set_width(textW);
        this._detail.text = String(this.payload.detail ?? '').replace(/\n/g, ' ');

        const font = String(style.font || 'Sans').replace(/["\\]/g, '').trim() || 'Sans';
        this._title.set_style(`font-family: "${font}"; font-size: ${style.title_pt}pt;`);
        this._detail.set_style(
            `font-family: "${font}"; font-size: ${style.detail_pt}pt; color: ${DETAIL_COLOR};`);

        const accent = mix(this.color, TITLE_WHITE, 0.55);
        const label = GLib.markup_escape_text(String(LABELS[this.kind] || this.kind), -1);
        const nm = GLib.markup_escape_text(String(this.payload.name ?? ''), -1);
        this._title.clutter_text.set_markup(
            `<span foreground="${hexColor(accent)}" weight="bold">${label}</span>` +
            `  <span foreground="#ffffff" weight="bold">${nm}</span>`);

        this.actor.add_child(this._title);
        this.actor.add_child(this._detail);

        this._textX = textX;
        this._textW = textW;
        this.actor.set_position(0, 0);
        this.area.queue_repaint();
    }

    /**
     * 量文字高度并做垂直居中。必须在 actor 已经挂到 stage 之后调用，
     * 否则 St 会报 “st_widget_get_theme_node called on the widget ... which is not in the stage”。
     */
    layoutText() {
        const style = this.style;
        const p = style.pad;
        const spacing = 3;
        const [, h1] = this._title.get_preferred_height(this._textW);
        const [, h2] = this._detail.get_preferred_height(this._textW);
        const ty = p + (style.card_h - (h1 + spacing + h2)) / 2;
        this._title.set_position(Math.round(this._textX), Math.round(ty));
        this._detail.set_position(Math.round(this._textX), Math.round(ty + h1 + spacing));
    }

    _repaint() {
        const area = this.area;
        if (!area)
            return;
        const cr = area.get_context();
        if (!cr)
            return;
        try {
            cr.save();
            cr.setOperator(Cairo.Operator.SOURCE);
            cr.setSourceRGBA(0, 0, 0, 0);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);
            // St.DrawingArea 内部按 resource_scale 建 buffer，并已经
            // cairo_surface_set_device_scale()；这里的坐标就是逻辑像素，
            // 不要再手动 cr.scale()，否则高缩放下会画错/裁切。
            drawCardBackground(cr, this.style, this.color);
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    /** 缩放变化后重画（surface 是设备像素，比例变了要重画，而不是拉伸）。 */
    repaint() {
        if (this.area)
            this.area.queue_repaint();
    }

    destroy() {
        if (this.timerId) {
            GLib.source_remove(this.timerId);
            this.timerId = 0;
        }
        if (this.actor) {
            this.actor.destroy();
            this.actor = null;
        }
    }
}
