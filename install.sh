#!/usr/bin/env bash
# proc-indicator 安装脚本（Ubuntu 26.04 / GNOME 50 + 其他桌面）
#
#   ./install.sh                  自动探测：GNOME + Wayland → GNOME Shell 扩展；否则 → GTK 浮窗
#   ./install.sh --backend=shell  强制安装 GNOME Shell 扩展（Ubuntu 26.04 默认桌面）
#   ./install.sh --backend=gtk    强制安装 GTK 浮窗（KDE / Xfce / MATE / i3 / XWayland）
#   ./install.sh --deps           用 apt 安装依赖（会调用 sudo）
#   ./install.sh --systemd        仅 GTK 后端：改用 systemd --user 服务自启
#   ./install.sh --no-autostart   不设置开机自启
#   ./install.sh --setcap         把 helper 装到 /usr/local/lib 并 setcap cap_net_admin+ep
#                                 （只有内核 < 6.6 才需要；会调用 sudo）
#   ./install.sh --no-start       装完不立即启动
#   ./install.sh --uninstall [--purge]   卸载（--purge 同时删除配置）
#
# Ubuntu 26.04 的 GNOME 会话只剩 Wayland，而 Mutter 不实现 wlr-layer-shell，
# 所以默认路径是「GNOME Shell 扩展绘制 + Python 守护进程推数据」。
# 需要立刻看到效果又不想装扩展时，可走 P-1 应急路径：
#   GDK_BACKEND=x11 python3 -m proc_indicator --backend x11 --stats
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
APPDIR="$PREFIX/share/proc-indicator"
BINDIR="$PREFIX/bin"
LIBDIR="$PREFIX/lib/proc-indicator"
CONFDIR="${XDG_CONFIG_HOME:-$HOME/.config}"
DATADIR="${XDG_DATA_HOME:-$HOME/.local/share}"
EXT_UUID="proc-indicator@hikari16665"
EXT_DEST="$DATADIR/gnome-shell/extensions/$EXT_UUID"
SYS_HELPER=/usr/local/lib/proc-indicator/proc-events-helper

APT_BASE=(python3 python3-gi python3-cairo gir1.2-rsvg-2.0 gcc libcap2-bin fonts-noto-cjk)
APT_GTK=(python3-gi-cairo gir1.2-gtk-4.0 libgtk-4-1)
APT_GTK_OPTIONAL=(libgtk4-layer-shell0 gir1.2-gtk4layershell-1.0)
APT_SHELL=(gnome-shell)

AUTOSTART=desktop SETCAP=0 DEPS=0 UNINSTALL=0 PURGE=0 START=1 BACKEND=auto
for a in "$@"; do
  case "$a" in
    --backend=*) BACKEND="${a#--backend=}" ;;
    --backend) echo "请用 --backend=shell 或 --backend=gtk" >&2; exit 2 ;;
    --deps) DEPS=1 ;;
    --systemd) AUTOSTART=systemd ;;
    --no-autostart) AUTOSTART=none ;;
    --setcap) SETCAP=1 ;;
    --no-start) START=0 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "未知参数: $a" >&2; exit 2 ;;
  esac
done

case "$BACKEND" in
  auto|shell|gtk) ;;
  *) echo "未知后端: $BACKEND（可选 auto / shell / gtk）" >&2; exit 2 ;;
esac

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m警告:\033[0m %s\n' "$*" >&2; }

have() { command -v "$1" >/dev/null 2>&1; }

detect_backend() {
  local desktop="${XDG_CURRENT_DESKTOP:-}" session="${XDG_SESSION_TYPE:-}"
  if [ "$BACKEND" != "auto" ]; then
    echo "$BACKEND"
    return
  fi
  if [ -n "${WAYLAND_DISPLAY:-}" ] || [ "$session" = "wayland" ]; then
    case "$desktop" in
      *GNOME*) if have gnome-shell; then echo shell; return; fi ;;
    esac
  fi
  echo gtk
}

stop_running() {
  if have systemctl && systemctl --user is-active -q proc-indicator.service 2>/dev/null; then
    systemctl --user stop proc-indicator.service || true
  fi
  pkill -x proc-indicator 2>/dev/null || true
}

disable_extension() {
  if have gnome-extensions; then
    gnome-extensions disable "$EXT_UUID" >/dev/null 2>&1 || true
  fi
}

# 去掉 GTK 后端的自启，避免和扩展各自拉起一个守护进程
remove_gtk_autostart() {
  rm -f "$CONFDIR/autostart/proc-indicator.desktop" \
        "$CONFDIR/systemd/user/proc-indicator.service"
  if have systemctl; then
    systemctl --user disable proc-indicator.service >/dev/null 2>&1 || true
  fi
}

if [ "$UNINSTALL" = 1 ]; then
  say "卸载 proc-indicator"
  stop_running
  disable_extension
  rm -rf "$EXT_DEST"
  if have systemctl; then
    systemctl --user disable proc-indicator.service >/dev/null 2>&1 || true
  fi
  rm -f "$CONFDIR/systemd/user/proc-indicator.service" "$CONFDIR/autostart/proc-indicator.desktop" \
        "$DATADIR/applications/proc-indicator.desktop" "$BINDIR/proc-indicator"
  rm -rf "$APPDIR" "$LIBDIR"
  if [ -e "$SYS_HELPER" ]; then
    say "删除系统 helper（sudo）"
    sudo rm -rf "$(dirname "$SYS_HELPER")"
  fi
  if [ "$PURGE" = 1 ]; then
    rm -rf "$CONFDIR/proc-indicator"
    say "已删除配置目录 $CONFDIR/proc-indicator"
  else
    say "保留配置目录 $CONFDIR/proc-indicator（--purge 可一并删除）"
  fi
  if have systemctl; then systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
  say "完成。Wayland 下扩展的启停需要重新登录后彻底生效。"
  exit 0
fi

BACKEND="$(detect_backend)"
say "后端：$BACKEND"

if [ "$DEPS" = 1 ]; then
  PKGS=("${APT_BASE[@]}")
  if [ "$BACKEND" = shell ]; then
    PKGS+=("${APT_SHELL[@]}")
  else
    PKGS+=("${APT_GTK[@]}")
  fi
  say "安装依赖: ${PKGS[*]}"
  sudo apt-get update
  sudo apt-get install -y "${PKGS[@]}"
  if [ "$BACKEND" = gtk ]; then
    # 仅 KDE/wlroots 系需要；24.10 之前没有这个包
    sudo apt-get install -y "${APT_GTK_OPTIONAL[@]}" \
      || warn "gtk4-layer-shell 不可用（Kubuntu 24.04 及更早）：Wayland 下将退回普通窗口。"
  fi
fi

say "检查运行环境"
BACKEND="$BACKEND" python3 - <<'PY' || { warn "Python 依赖不满足，可以运行 ./install.sh --deps"; exit 1; }
import os, sys
import gi

backend = os.environ["BACKEND"]
assert sys.version_info >= (3, 11), "需要 Python 3.11+（用到 tomllib）"
import tomllib  # noqa: F401
print(f"  Python {sys.version.split()[0]}")

if backend == "shell":
    import gi  # noqa: F401
    import cairo  # noqa: F401
    from gi.repository import Gio, GLib  # noqa: F401
    print("  GLib/Gio/pycairo: 已安装")
    try:
        from gi.repository import PangoCairo  # noqa: F401
        print("  PangoCairo: 已安装（颜色轮换/样式映射可用）")
    except Exception:
        print("  PangoCairo: 未安装（publish 模式仍可用；建议 apt install python3-gi-cairo）")
else:
    gi.require_version("Gtk", "4.0")
    gi.require_foreign("cairo")
    from gi.repository import Gtk
    print(f"  GTK {Gtk.get_major_version()}.{Gtk.get_minor_version()}.{Gtk.get_micro_version()}，cairo: 已安装")
    try:
        gi.require_version("Gtk4LayerShell", "1.0")
        from gi.repository import Gtk4LayerShell  # noqa: F401
        print("  gtk4-layer-shell: 已安装")
    except Exception:
        print("  gtk4-layer-shell: 未安装（Wayland 下无法贴边/置顶；Kubuntu 建议 apt install gir1.2-gtk4layershell-1.0）")
PY

if [ "$BACKEND" = shell ]; then
  if ! have gnome-shell; then
    warn "找不到 gnome-shell，无法确认扩展兼容性（需要 GNOME Shell 50）。"
  else
    SHELL_VER="$(gnome-shell --version 2>/dev/null | awk '{print $3}')"
    SHELL_MAJOR="${SHELL_VER%%.*}"
    case "$SHELL_MAJOR" in
      ''|*[!0-9]*) warn "无法解析 GNOME Shell 版本：$SHELL_VER" ;;
      *) if [ "$SHELL_MAJOR" -lt 50 ]; then
           warn "检测到 GNOME Shell $SHELL_VER；扩展 metadata 只声明了 50，低版本可能无法加载。"
         fi ;;
    esac
  fi
fi

say "复制程序到 $APPDIR"
stop_running
rm -rf "$APPDIR"
mkdir -p "$APPDIR" "$BINDIR" "$LIBDIR"
cp -r "$SRC/proc_indicator" "$SRC/data" "$SRC/helper" "$APPDIR/"
cp "$SRC/README.md" "$APPDIR/" 2>/dev/null || true
mkdir -p "$APPDIR/docs" && cp "$SRC/docs/ubuntu-26.04-port.md" "$APPDIR/docs/" 2>/dev/null || true
find "$APPDIR" -name '__pycache__' -prune -exec rm -rf {} +
sed "s#@APPDIR@#$APPDIR#" "$SRC/bin/proc-indicator" > "$BINDIR/proc-indicator"
chmod 755 "$BINDIR/proc-indicator"

HELPER=""
if have gcc; then
  say "编译 netlink helper"
  gcc -O2 -Wall -o "$APPDIR/helper/proc-events-helper" "$SRC/helper/proc-events-helper.c"
  install -Dm755 "$APPDIR/helper/proc-events-helper" "$LIBDIR/proc-events-helper"
  HELPER="$LIBDIR/proc-events-helper"
else
  warn "没有 gcc，跳过 helper（将回退到轮询 /proc，拿不到退出码）。apt install gcc 后重新运行本脚本即可。"
fi

KVER="$(uname -r | cut -d. -f1-2)"
KMAJ="${KVER%%.*}"; KMIN="${KVER#*.}"; KMIN="${KMIN%%[^0-9]*}"
if [ -n "$HELPER" ]; then
  if [ "$SETCAP" = 1 ]; then
    say "安装有权限的 helper 到 $SYS_HELPER（sudo）"
    sudo install -Dm755 "$HELPER" "$SYS_HELPER"
    sudo setcap cap_net_admin+ep "$SYS_HELPER"
    getcap "$SYS_HELPER" 2>/dev/null || /usr/bin/getcap "$SYS_HELPER" || true
  elif [ "$KMAJ" -lt 6 ] || { [ "$KMAJ" -eq 6 ] && [ "$KMIN" -lt 6 ]; }; then
    warn "内核 $KVER < 6.6：普通用户订阅 proc connector 需要 CAP_NET_ADMIN，请加 --setcap 重新运行，否则会自动回退到轮询。"
  else
    say "内核 $KVER ≥ 6.6：普通用户即可订阅 proc connector，不需要 setcap"
  fi
fi

mkdir -p "$CONFDIR/proc-indicator"
if [ ! -e "$CONFDIR/proc-indicator/config.toml" ]; then
  cp "$SRC/data/default-config.toml" "$CONFDIR/proc-indicator/config.toml"
  say "已生成配置文件 $CONFDIR/proc-indicator/config.toml"
else
  say "保留已有配置 $CONFDIR/proc-indicator/config.toml"
fi

# 应用菜单项只给 GTK 后端；shell 后端由扩展持有守护进程，不需要自启条目
if [ "$BACKEND" = gtk ]; then
  mkdir -p "$DATADIR/applications"
  sed -e "s#@BINDIR@#$BINDIR#g" "$SRC/packaging/proc-indicator.desktop" \
    > "$DATADIR/applications/proc-indicator.desktop"
  rm -f "$CONFDIR/autostart/proc-indicator.desktop"
  case "$AUTOSTART" in
    desktop)
      mkdir -p "$CONFDIR/autostart"
      cp "$DATADIR/applications/proc-indicator.desktop" "$CONFDIR/autostart/proc-indicator.desktop"
      say "已设置桌面自启: $CONFDIR/autostart/proc-indicator.desktop"
      ;;
    systemd)
      mkdir -p "$CONFDIR/systemd/user"
      sed -e "s#@BINDIR@#$BINDIR#g" -e "s#@APPDIR@#$APPDIR#g" \
        "$SRC/packaging/proc-indicator.service" > "$CONFDIR/systemd/user/proc-indicator.service"
      if systemctl --user daemon-reload && systemctl --user enable proc-indicator.service; then
        say "已启用 systemd --user 服务 proc-indicator.service"
      else
        warn "systemctl --user 失败（不在图形会话里？）。登录后执行: systemctl --user enable --now proc-indicator.service"
      fi
      ;;
    none) say "未设置开机自启" ;;
  esac
else
  remove_gtk_autostart
  rm -f "$DATADIR/applications/proc-indicator.desktop"
  if [ ! -d "$SRC/ubuntu/extension/$EXT_UUID" ]; then
    warn "缺少扩展目录 $SRC/ubuntu/extension/$EXT_UUID（请从完整仓库运行 install.sh）"
    exit 1
  fi
  say "安装 GNOME Shell 扩展到 $EXT_DEST"
  rm -rf "$EXT_DEST"
  mkdir -p "$(dirname "$EXT_DEST")"
  cp -r "$SRC/ubuntu/extension/$EXT_UUID" "$EXT_DEST"
  if [ -d "$EXT_DEST/schemas" ] && have glib-compile-schemas; then
    glib-compile-schemas "$EXT_DEST/schemas" 2>/dev/null || true
  fi
  if have gnome-extensions; then
    if gnome-extensions enable "$EXT_UUID" >/dev/null 2>&1; then
      say "已启用扩展 $EXT_UUID"
    else
      warn "无法立即启用扩展（当前会话可能还没扫描到新目录）。"
    fi
  else
    warn "找不到 gnome-extensions 命令，请手动启用扩展 $EXT_UUID。"
  fi
  warn "Wayland 下扩展代码的加载/更新只能重新登录后生效；首次安装请注销再登录。"
fi

if [ "$START" = 1 ] && { [ -n "${WAYLAND_DISPLAY:-}" ] || [ -n "${DISPLAY:-}" ]; }; then
  if [ "$BACKEND" = shell ]; then
    say "扩展会在启用后自动拉起守护进程；若刚装好请注销重新登录。"
  elif [ "$AUTOSTART" = systemd ]; then
    systemctl --user restart proc-indicator.service
    say "已启动。试试在终端里运行几个命令，右下角会出现卡片。"
  else
    nohup "$BINDIR/proc-indicator" >/dev/null 2>&1 &
    say "已启动。试试在终端里运行几个命令，右下角会出现卡片。"
  fi
fi

if [ "$BACKEND" = shell ]; then
  say "安装完成。配置在 $CONFDIR/proc-indicator/config.toml，保存后 0.3 秒内生效。"
  say "调试：journalctl --user -f -o cat /usr/bin/gnome-shell  |  dbus-monitor \"interface='io.github.procindicator.Overlay'\""
else
  say "安装完成。编辑 $CONFDIR/proc-indicator/config.toml 修改黑名单/颜色，保存后自动生效。"
fi
