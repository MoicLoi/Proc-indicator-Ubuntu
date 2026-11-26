"""``--publish`` 后端：把卡片事件通过 D-Bus 推给 GNOME Shell 扩展。

设计约定（见 docs/ubuntu-26.04-port.md §4）：

* 扩展是 D-Bus **服务端**，本模块是客户端；
* 业务判断全部留在 Python 侧（颜色、create_cycle 轮换、限流、合并），
  扩展只负责“画”；
* 事件仍然只从 :meth:`proc_indicator.pipeline.EventPipeline` 的 sink 进来，
  这里不另写一套事件处理。
"""
from __future__ import annotations

import json
import time
import sys

from . import icons

BUS_NAME = "io.github.procindicator.Overlay"
OBJECT_PATH = "/io/github/procindicator/Overlay"
IFACE = "io.github.procindicator.Overlay"
PROTOCOL_VERSION = "1"


def log(*a):
    print("[proc-indicator]", *a, file=sys.stderr, flush=True)


def _fnum(cfg, key, default, lo=None, hi=None) -> float:
    return cfg.num("appearance", key, default, lo, hi)


def style_payload(cfg) -> dict:
    """把 Config 映射成扩展认识的 ApplyStyle JSON（§4.3）。

    扩展不解析 TOML，也不需要知道 ``cursor_source`` 这类只在 GTK 后端有意义的项。
    """
    colors = {k: list(cfg.color(k)) for k in ("create", "exit", "exec", "merged")}
    behavior = {
        "timeout": cfg.num("behavior", "timeout", 6.0, 0.5, 600.0),
        "slide_in": cfg.num("behavior", "slide_in", 0.45, 0.05, 3.0),
        "slide_out": cfg.num("behavior", "slide_out", 0.45, 0.05, 3.0),
        "slide_delay": cfg.num("behavior", "slide_delay", 0.08, 0.0, 1.0),
        "move": cfg.num("behavior", "move", 0.25, 0.05, 3.0),
        "fade_out": cfg.num("behavior", "fade_out", 0.8, 0.05, 10.0),
        "max_cards": cfg.num("behavior", "max_cards", 5, 1, 200),
        "hover_avoid": bool(cfg.get("behavior", "hover_avoid", True)),
        "hover_shift": cfg.num("behavior", "hover_shift", 260, 20, 2000),
        "hover_duration": cfg.num("behavior", "hover_duration", 0.22, 0.05, 2.0),
    }
    return {
        "card_w": _fnum(cfg, "card_width", 340, 160, 1200),
        "card_h": _fnum(cfg, "card_height", 56, 32, 200),
        "gap": _fnum(cfg, "gap", 10, 0, 100),
        "radius": _fnum(cfg, "radius", 6, 0, 30),
        "glow": _fnum(cfg, "glow_size", 14, 0, 60),
        "glow_strength": _fnum(cfg, "glow_strength", 1.0, 0.0, 3.0),
        "bg_opacity": _fnum(cfg, "background_opacity", 0.78, 0.0, 1.0),
        "fill": _fnum(cfg, "fill_strength", 1.0, 0.0, 2.0),
        "icon_size": _fnum(cfg, "icon_size", 32, 8, 128),
        "font": str(cfg.get("appearance", "font", "Sans")),
        "title_pt": _fnum(cfg, "title_size", 10.5, 5.0, 40.0),
        "detail_pt": _fnum(cfg, "detail_size", 8.5, 5.0, 40.0),
        "margin_right": _fnum(cfg, "margin_right", 10, 0, 2000),
        "margin_bottom": _fnum(cfg, "margin_bottom", 10, 0, 2000),
        "monitor": cfg.num("appearance", "monitor", -1),
        "colors": colors,
        "behavior": behavior,
    }


def _style_state(cfg):
    """颜色轮换状态在 Python 侧（render.Style 持有 create_cycle 的游标）。"""
    from .render import Style
    return Style(cfg)


class PublishSink:
    """EventPipeline 的 sink：把 DisplayEvent 序列化成 §4.2 载荷并推给扩展。"""

    def __init__(self, cfg, *, print_events=False, dry_run=False):
        self.cfg = cfg
        self.print_events = print_events
        self.dry_run = dry_run
        self.style = _style_state(cfg)
        self.style_json = style_payload(cfg)
        self.proxy = None
        self.seq = 0
        self.pushed = 0
        self.errors = 0
        self._logged_errors = 0

    # ---------- D-Bus ----------
    def connect(self) -> bool:
        """创建 Gio.DBusProxy；扩展没导出名字时返回 False（不抛异常）。"""
        if self.dry_run:
            return True
        from gi.repository import Gio

        flags = (Gio.DBusProxyFlags.DO_NOT_AUTO_START
                 | Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES)
        try:
            self.proxy = Gio.DBusProxy.new_for_bus_sync(
                Gio.BusType.SESSION, flags, None, BUS_NAME, OBJECT_PATH, IFACE, None)
        except Exception as e:  # noqa: BLE001
            log("连接 GNOME Shell 扩展失败:", e)
            self.proxy = None
            return False
        try:
            version = self.proxy.call_sync("Ping", None, Gio.DBusCallFlags.NONE,
                                           1500, None).unpack()[0]
            log(f"GNOME Shell 扩展已连接（overlay 协议 v{version}）")
        except Exception as e:  # noqa: BLE001
            log("扩展 Ping 失败（接口可能不匹配）:", e)
        return True

    def send_style(self):
        """把当前配置推给扩展；配置热重载后再调用一次。"""
        if self.dry_run or self.proxy is None:
            return
        self._call("ApplyStyle", self.style_json)

    def _call(self, method: str, payload: dict):
        from gi.repository import Gio, GLib
        if self.proxy is None:
            return
        try:
            body = GLib.Variant("(s)", (json.dumps(payload, ensure_ascii=False),))
            self.proxy.call(method, body, Gio.DBusCallFlags.NONE, 1000, None,
                            self._on_call_done)
        except Exception as e:  # noqa: BLE001
            self._on_error(e)

    def _on_call_done(self, proxy, result):
        try:
            proxy.call_finish(result)
        except Exception as e:  # noqa: BLE001
            self._on_error(e)

    def _on_error(self, e):
        self.errors += 1
        if self._logged_errors < 3 or self.errors % 100 == 0:
            self._logged_errors += 1
            log("推送卡片失败（第 %d 次）: %s" % (self.errors, e))

    # ---------- 卡片 ----------
    def payload_for(self, ev) -> dict:
        if ev.info is not None:
            icon_name, icon_path = icons.resolve(ev.info)
        else:
            icon_name, icon_path = icons.resolve_names(
                ["view-list-symbolic", "dialog-information-symbolic"])
        color = self.style.color_for(ev.kind)
        self.seq += 1
        return {
            "seq": self.seq,
            "kind": ev.kind,
            "name": ev.name,
            "detail": ev.detail,
            "icon_name": icon_name or "",
            "icon_path": icon_path or "",
            "color": [round(float(c), 6) for c in color],
            "pid": int(ev.pid or 0),
            "ts": round(time.monotonic(), 6),
        }

    def push(self, ev):
        payload = self.payload_for(ev)
        if self.print_events:
            print(json.dumps(payload, ensure_ascii=False), flush=True)
        self.pushed += 1
        if self.dry_run:
            return
        self._call("PushCard", payload)

    # ---------- 配置 ----------
    def apply_config(self, cfg):
        self.cfg = cfg
        old_cycle = getattr(self.style, "_cycle_i", 0)
        self.style = _style_state(cfg)
        self.style._cycle_i = old_cycle
        self.style_json = style_payload(cfg)
        self.send_style()


class NameWatch:
    """Gio.bus_watch_name 的薄封装：名字出现/消失时回调，close() 时注销。"""

    def __init__(self, bus_name, *, on_appeared=None, on_vanished=None):
        from gi.repository import Gio
        self._gio = Gio
        self._id = Gio.bus_watch_name(
            Gio.BusType.SESSION, bus_name, Gio.BusNameWatcherFlags.NONE,
            lambda *a: on_appeared and on_appeared(),
            lambda *a: on_vanished and on_vanished())

    def close(self):
        if self._id:
            try:
                self._gio.bus_unwatch_name(self._id)
            except Exception:  # noqa: BLE001
                pass
            self._id = 0
