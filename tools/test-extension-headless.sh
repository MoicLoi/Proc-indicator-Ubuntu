#!/usr/bin/env bash
# 在私有 D-Bus 会话里启动一个 headless GNOME Shell，加载扩展并跑一次
# Ping / PushCard 冒烟测试。不需要注销当前桌面，也不会碰你的真实配置。
#
#   tools/test-extension-headless.sh
#
# 退出码 0 = 扩展加载、D-Bus 接口、PushCard 都正常，日志里没有 JS 异常。
set -euo pipefail

if [ "${PI_TEST_INNER:-0}" != "1" ]; then
  exec dbus-run-session -- env PI_TEST_INNER=1 bash "$0" "$@"
fi

SRC="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$SRC/ubuntu/extension/proc-indicator@hikari16665"
UUID="proc-indicator@hikari16665"
TMP="$(mktemp -d /tmp/pi-headless.XXXXXX)"
SHELL_PID=""

cleanup() {
  if [ -n "$SHELL_PID" ]; then
    kill "$SHELL_PID" 2>/dev/null || true
    wait "$SHELL_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

export XDG_DATA_HOME="$TMP/data"
export XDG_CONFIG_HOME="$TMP/config"
export XDG_CACHE_HOME="$TMP/cache"
export XDG_RUNTIME_DIR="$TMP/runtime"
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=ubuntu:GNOME
export MUTTER_DEBUG_DUMMY_MODE_SPECS=1280x800
export G_MESSAGES_DEBUG=all
export PROC_INDICATOR_BIN="$SRC/bin/proc-indicator"
mkdir -p "$XDG_DATA_HOME/gnome-shell/extensions" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
cp -r "$EXT" "$XDG_DATA_HOME/gnome-shell/extensions/"

echo "==> 启动 headless GNOME Shell（日志 $TMP/shell.log）"
gnome-shell --headless --wayland --virtual-monitor 1280x800 --no-x11 > "$TMP/shell.log" 2>&1 &
SHELL_PID=$!

for _ in $(seq 1 30); do
  if gnome-extensions list 2>/dev/null | grep -qx "$UUID"; then break; fi
  sleep 1
done
if ! gnome-extensions list 2>/dev/null | grep -qx "$UUID"; then
  echo "!! 扩展没有被 shell 扫描到" >&2
  tail -40 "$TMP/shell.log" >&2
  exit 1
fi

echo "==> 启用扩展"
gnome-extensions enable "$UUID"
sleep 4

echo "==> Ping"
PING="$(gdbus call --session --dest io.github.procindicator.Overlay \
  --object-path /io/github/procindicator/Overlay \
  --method io.github.procindicator.Overlay.Ping)"
echo "    $PING"

echo "==> PushCard"
gdbus call --session --dest io.github.procindicator.Overlay \
  --object-path /io/github/procindicator/Overlay \
  --method io.github.procindicator.Overlay.PushCard \
  '{"seq":1,"kind":"create","name":"bash","detail":"(1234) bash -c test","icon_name":"utilities-terminal","icon_path":"","color":[0,0.898,1],"pid":1234,"ts":1}' \
  >/dev/null
sleep 1

FAIL=0
if grep -qE "JS ERROR|Gjs-CRITICAL|TypeError|No property" "$TMP/shell.log"; then
  echo "!! 扩展日志里有 JS 异常：" >&2
  grep -nE "JS ERROR|Gjs-CRITICAL|TypeError|No property" "$TMP/shell.log" | head -20 >&2
  FAIL=1
fi
if grep -q "工作区" "$TMP/shell.log"; then
  grep "工作区" "$TMP/shell.log" | tail -1
fi
if [ "$FAIL" = 0 ]; then
  echo "==> 通过：扩展加载 + D-Bus + PushCard 均正常，无 JS 异常"
fi
exit "$FAIL"
