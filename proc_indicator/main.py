"""入口：解析参数、选择事件来源、加载配置并监视变化、启动 GTK 或 publish 后端。

两条显示路径共用同一套数据面（``pipeline`` / ``sources`` / ``procinfo`` / ``filters``）：

* GTK：本进程直接画浮窗（Arch/KDE，或 X11/XWayland 的 P-1 应急路径）；
* publish：本进程只做数据源，卡片经 D-Bus 交给 GNOME Shell 扩展绘制
  （Ubuntu 26.04 / GNOME 50 / Wayland）。
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.util
import json
import os
import signal
import sys
from pathlib import Path

LAYER_LIB = "libgtk4-layer-shell.so.0"


def _want_wayland(args) -> bool:
    if args.backend == "wayland":
        return True
    if args.backend == "x11":
        return False
    # 显式 GDK_BACKEND=x11（P-1 应急路径）时不要再尝试 layer-shell
    gdk = (os.environ.get("GDK_BACKEND") or "").split(",")[0].strip().lower()
    if gdk == "x11":
        return False
    return bool(os.environ.get("WAYLAND_DISPLAY")) or os.environ.get("XDG_SESSION_TYPE") == "wayland"


def _is_gnome_wayland() -> bool:
    desktop = os.environ.get("XDG_CURRENT_DESKTOP", "").upper()
    wayland = (os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland"
               or bool(os.environ.get("WAYLAND_DISPLAY")))
    return wayland and "GNOME" in desktop


def _maybe_reexec_with_preload(args):
    """gtk4-layer-shell 必须在 libwayland-client 之前加载，Python 里只能用 LD_PRELOAD 实现。"""
    if not _want_wayland(args) or os.environ.get("PROC_INDICATOR_PRELOADED"):
        return
    lib = ctypes.util.find_library("gtk4-layer-shell") or LAYER_LIB
    env = dict(os.environ)
    env["LD_PRELOAD"] = (lib + " " + env.get("LD_PRELOAD", "")).strip()
    env["PROC_INDICATOR_PRELOADED"] = "1"
    os.execvpe(sys.executable, [sys.executable, "-m", "proc_indicator"] + sys.argv[1:], env)


def _set_process_name(name: bytes = b"proc-indicator"):
    try:
        libc = ctypes.CDLL(None)
        libc.prctl(15, ctypes.c_char_p(name), 0, 0, 0)  # PR_SET_NAME
    except Exception:
        pass


def parse_args(argv=None):
    p = argparse.ArgumentParser(prog="proc-indicator", description="带霓虹发光效果的进程事件桌面浮窗")
    p.add_argument("--config", type=Path, help="配置文件路径（默认 ~/.config/proc-indicator/config.toml）")
    p.add_argument("--source", choices=["auto", "netlink", "poll"], help="覆盖配置里的事件来源")
    p.add_argument("--backend", choices=["auto", "wayland", "x11"], default="auto",
                   help="强制使用 Wayland layer-shell 或 X11 回退")
    p.add_argument("--publish", action="store_true",
                   help="不画窗口：通过 D-Bus 把卡片推给 GNOME Shell 扩展（Ubuntu 26.04 / GNOME 50）")
    p.add_argument("--dry-run", action="store_true",
                   help="publish 模式但不连 D-Bus（配合 --print-events 调试载荷/做 CI）")
    p.add_argument("--publish-wait", type=float, default=5.0, metavar="SEC",
                   help="--publish 等待扩展导出 D-Bus 名字的秒数（默认 5）")
    p.add_argument("--demo", action="store_true", help="演示模式：生成一些假事件（截图/调样式用）")
    p.add_argument("--replay", type=Path, help="把文件里的 helper JSON 行当作事件回放（测试用）")
    p.add_argument("--stats", action="store_true", help="每 5 秒在 stderr 打印事件统计")
    p.add_argument("--print-events", action="store_true",
                   help="把要显示的卡片同时打印到 stdout（publish 模式下打印完整 D-Bus 载荷）")
    p.add_argument("--version", action="store_true")
    return p.parse_args(argv)


# --------------------------------------------------------------------------- #
# 两条路径共用的装配代码
# --------------------------------------------------------------------------- #

def build_source(args, cfg, pipe, on_fatal):
    """装配事件来源（GTK 与 publish 共用），返回 source 实例或 None。

    ``on_fatal(reason)`` 只在用户显式要求 ``--source netlink`` 且失败时调用；
    ``auto`` 模式下失败一律回退到轮询，与上游行为一致。
    """
    from .sources import NetlinkSource, PollSource, find_helper, log

    def start_poll(reason=None):
        if reason:
            log("回退到轮询 /proc：", reason)
        src = PollSource(cfg.num("source", "poll_interval", 0.5, 0.1, 10.0), pipe.feed)
        src.start()
        log(f"事件来源：轮询 /proc（间隔 {src.interval}s）")
        return src

    mode = args.source or str(cfg.get("source", "mode", "auto"))
    if args.demo:
        from .demo import Demo
        src = Demo(pipe.feed)
        src.start()
        return src
    if args.replay:
        from .demo import Replay
        src = Replay(args.replay, pipe.feed)
        src.start()
        return src
    if mode == "poll":
        return start_poll()

    helper = find_helper(str(cfg.get("source", "helper", "")))
    if not helper:
        if mode == "netlink":
            on_fatal("找不到 proc-events-helper，无法使用 netlink")
            return None
        return start_poll("找不到 proc-events-helper")

    def failed(reason):
        if mode == "netlink":
            on_fatal("netlink 事件源失败：" + str(reason))
        else:
            start_poll(reason)

    src = NetlinkSource(helper, pipe.feed, failed)
    src.start()
    log("事件来源：netlink proc connector，helper =", helper)
    return src


def _watch_config(cfg_path, on_reload):
    """监视配置文件所在目录（兼容编辑器“写临时文件再改名”的保存方式）。"""
    from gi.repository import Gio, GLib

    from . import config as cfgmod
    from .sources import log

    timer = [0]

    def do_reload():
        timer[0] = 0
        new = cfgmod.load(cfg_path)
        for e in new.errors:
            log(e)
        on_reload(new)
        log("配置已重新加载")
        return False

    def on_changed(mon, f, other, ev):
        names = {f.get_basename() if f else None, other.get_basename() if other else None}
        if cfg_path.name in names and not timer[0]:
            timer[0] = GLib.timeout_add(300, do_reload)

    if not cfg_path.parent.exists():
        return None
    mon = Gio.File.new_for_path(str(cfg_path.parent)).monitor_directory(
        Gio.FileMonitorFlags.WATCH_MOVES, None)
    mon.connect("changed", on_changed)
    return mon


def _start_stats(pipe, extra, log):
    """每 5 秒把管线统计（以及后端自己的计数）打到 stderr。"""
    from gi.repository import GLib

    def stats():
        s = dict(pipe.stats)
        try:
            s.update(extra() or {})
        except Exception:  # noqa: BLE001
            pass
        print("[proc-indicator] stats", json.dumps(s, ensure_ascii=False),
              file=sys.stderr, flush=True)
        return True

    GLib.timeout_add_seconds(5, stats)


# --------------------------------------------------------------------------- #
# GTK 后端
# --------------------------------------------------------------------------- #

def run_gtk(args) -> int:
    _maybe_reexec_with_preload(args)
    _set_process_name()

    import gi
    gi.require_version("Gtk", "4.0")
    from gi.repository import Gio, GLib, Gtk

    from . import config as cfgmod
    from .filters import Filter
    from .pipeline import EventPipeline
    from .sources import log
    from .window import Overlay

    cfg_path = args.config or cfgmod.ensure_user_config()
    cfg = cfgmod.load(cfg_path)
    for e in cfg.errors:
        log(e)

    layer = None
    if _want_wayland(args):
        try:
            gi.require_version("Gtk4LayerShell", "1.0")
            from gi.repository import Gtk4LayerShell as layer  # noqa: N813
        except (ValueError, ImportError) as e:
            log("没有找到 gtk4-layer-shell（", e, "），无法在 Wayland 上做置顶浮窗")
            layer = None

    # GNOME 的 Mutter 不实现 wlr-layer-shell：宁可直接报错，也不要跑到屏幕中央抢焦点。
    if layer is None and _want_wayland(args) and _is_gnome_wayland():
        log("GNOME（Mutter）不支持 wlr-layer-shell，GTK 浮窗在 Wayland 下无法贴边/置顶/点击穿透。")
        log("请改用 GNOME Shell 扩展： proc-indicator --publish")
        log("或走 P-1 应急路径（XWayland）： GDK_BACKEND=x11 proc-indicator --backend x11")
        return 1
    app = Gtk.Application(application_id="io.github.procindicator",
                          flags=Gio.ApplicationFlags.NON_UNIQUE)
    state = {}

    def on_activate(app):
        nonlocal layer
        Gtk.Settings.get_default()
        if layer is not None and not layer.is_supported():
            log("当前合成器不支持 wlr-layer-shell，回退为普通窗口（可能无法置顶/定位）")
            layer = None
        overlay = Overlay(app, cfg, layer)
        overlay.show()
        GLib.idle_add(lambda: overlay.start_cursor() and False)
        flt = Filter(cfg)

        def sink(ev):
            if args.print_events:
                print(json.dumps({"kind": ev.kind, "name": ev.name, "detail": ev.detail},
                                 ensure_ascii=False), flush=True)
            overlay.add(ev)

        pipe = EventPipeline(cfg, flt, sink)
        state.update(overlay=overlay, pipe=pipe, source=None)
        state["source"] = build_source(args, cfg, pipe, lambda reason: (log(reason), app.quit()))

        def on_reload(new):
            overlay.apply_config(new)
            pipe.reconfigure(new, Filter(new))

        state["monitor"] = _watch_config(cfg_path, on_reload)

        if args.stats:
            _start_stats(pipe, lambda: {"frames": overlay.frames}, log)

    app.connect("activate", on_activate)
    app.hold()
    for sig in (signal.SIGINT, signal.SIGTERM):
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, lambda *a: (app.quit(), False)[1])
    rc = app.run([sys.argv[0]])
    src = state.get("source")
    if src is not None:
        src.stop()
    ov = state.get("overlay")
    if ov is not None and ov.cursor is not None:
        ov.cursor.stop()   # 卸载 KWin 光标脚本
    return rc


# --------------------------------------------------------------------------- #
# publish 后端（GNOME Shell 扩展）
# --------------------------------------------------------------------------- #

def run_publish(args) -> int:
    _set_process_name()

    from gi.repository import GLib

    from . import config as cfgmod
    from .filters import Filter
    from .pipeline import EventPipeline
    from .publish import BUS_NAME, NameWatch, PublishSink
    from .sources import log

    cfg_path = args.config or cfgmod.ensure_user_config()
    cfg = cfgmod.load(cfg_path)
    for e in cfg.errors:
        log(e)

    loop = GLib.MainLoop()
    sink = PublishSink(cfg, print_events=args.print_events, dry_run=args.dry_run)
    state = {"started": False, "pipe": None, "source": None,
             "monitor": None, "wait": 0}
    watches = []

    def on_reload(new):
        nonlocal cfg
        cfg = new
        sink.apply_config(new)
        if state["pipe"] is not None:
            state["pipe"].reconfigure(new, Filter(new))

    def start_events():
        if state["started"]:
            return
        state["started"] = True
        pipe = EventPipeline(cfg, Filter(cfg), sink.push)
        state["pipe"] = pipe
        state["source"] = build_source(args, cfg, pipe,
                                       lambda reason: (log(reason), loop.quit()))
        state["monitor"] = _watch_config(cfg_path, on_reload)
        if args.stats:
            _start_stats(pipe, lambda: {"pushed": sink.pushed, "dbus_errors": sink.errors}, log)
        log("事件来源已启动，卡片将通过 D-Bus 推送给 GNOME Shell")

    if args.dry_run:
        log("dry-run：不连接 D-Bus，只生成卡片载荷")
        start_events()
    else:
        def on_ready():
            if state["started"] or sink.proxy is not None:
                return
            if not sink.connect():
                return
            if state["wait"]:
                GLib.source_remove(state["wait"])
                state["wait"] = 0
            sink.send_style()
            start_events()

        def on_wait_timeout():
            state["wait"] = 0
            if state["started"]:
                return False
            log(f"未找到 {BUS_NAME}（GNOME Shell 扩展未启用，或本会话尚未重新登录）")
            loop.quit()
            return False

        def on_bus_vanished():
            # 名字消失（扩展被停用/崩溃）时退出，交给扩展重新拉起；
            # 注意 Gio.bus_watch_name 在“本来就没有这个名字”时也会立刻回调 vanished，
            # 所以必须用 started 区分“连上过”与“从来没出现”。
            if state["started"]:
                log("GNOME Shell 扩展的 D-Bus 名字已消失，守护进程退出")
                loop.quit()

        shell_seen = [False]

        def on_shell_appeared():
            shell_seen[0] = True

        def on_shell_vanished():
            if shell_seen[0]:
                loop.quit()

        watches.append(NameWatch(BUS_NAME, on_appeared=on_ready, on_vanished=on_bus_vanished))
        # 扩展进程内运行；Shell 消失（注销/崩溃）时守护进程必须退出，避免孤儿。
        watches.append(NameWatch("org.gnome.Shell", on_appeared=on_shell_appeared,
                                 on_vanished=on_shell_vanished))
        wait_ms = max(100, int(args.publish_wait * 1000))
        state["wait"] = GLib.timeout_add(wait_ms, on_wait_timeout)

    for sig in (signal.SIGINT, signal.SIGTERM):
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig,
                             lambda *a: (loop.quit(), False)[1])

    try:
        loop.run()
    finally:
        if state["wait"]:
            GLib.source_remove(state["wait"])
        for w in watches:
            w.close()
        src = state.get("source")
        if src is not None:
            src.stop()
    return 0


def main(argv=None):
    args = parse_args(argv)
    if args.version:
        from . import __version__
        print(__version__)
        return 0
    if args.dry_run:
        args.publish = True
    if args.publish:
        return run_publish(args)
    return run_gtk(args)


if __name__ == "__main__":
    sys.exit(main())
