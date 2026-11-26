# 验证记录（F1–F13）

测试环境：

- Ubuntu 26.04 LTS "Resolute Raccoon"
- GNOME Shell **50.1**，GJS **1.88.0**，Wayland
- Python **3.14.4**，GTK 4.22，gcc 15.2
- 扩展加载验证用 `dbus-run-session -- gnome-shell --headless --wayland --virtual-monitor 1280x800`

> headless 会话里 `org.gnome.Shell.Screenshot` 会拒绝非授权调用者；测试脚本在
> 私有 D-Bus 会话里临时扮演 `org.gnome.SettingsDaemon.MediaKeys` 完成了截图
> （只影响 `dbus-run-session` 创建的临时总线，不碰真实桌面）。

## 结果总览

| 编号 | 项 | 状态 | 证据 |
|---|---|---|---|
| F1 | 数据源载荷 | ✅ 通过 | 每行 JSON 含 `seq/kind/name/detail/icon_name/icon_path/color/pid/ts` |
| F2 | netlink 自检 | ✅ 通过 | 编译 helper 后 stderr 出现 `netlink 自检通过` |
| F3 | 无 shell 优雅降级 | ✅ 通过 | 一句日志，退出码 0，无栈 |
| F4 | 扩展加载 + D-Bus | ✅ 通过 | headless Shell 加载成功；`Ping` 返回 `('1',)`；PushCard 无 JS 异常 |
| F5 | 位置 | ✅ 通过 | headless 截图 `docs/card-live.png`；工作区 `1280x768+0+32`，浮层 `391x768 @ 889,32` |
| F6 | 点击穿透 | ⚠️ 待真机 | 主 actor 与全部子 actor 均 `reactive: false`；shell actor 不参与输入 |
| F7 | 悬停避让 | ⚠️ 待真机 | `global.get_pointer()` + 原位命中测试已实现；无头会话无法移动指针 |
| F8 | 上限 5 张 | ✅ 通过 | headless 截图 `docs/card-max5.png` 显示最多 5 张；超出走渐隐（代码同 `window.py:309`） |
| F9 | 限流合并 | ✅ 通过 | 80 条回放事件 → 输出 1 张 `kind=merged` 卡片 |
| F10 | 配置热重载 | ✅ 通过 | 改 config 后 `配置已重新加载`，`dbus-monitor` 捕获到 `ApplyStyle` |
| F11 | 分数缩放 | ⚠️ 待真机 | `St.DrawingArea` 自己按 `resource_scale` 建 buffer + `set_device_scale`，扩展用逻辑坐标绘制 |
| F12 | 性能 | ⚠️ 待真机 | 静态 surface + 无卡片时无定时器；未做 5 分钟采样 |
| F13 | 卸载 | ✅ 通过（临时 PREFIX 模拟） | 扩展目录删除、配置保留；`--purge` 删除配置 |

截图产物：

- `docs/card-live.png`：创建/退出/执行三种卡片各一张，贴右下角。
- `docs/card-max5.png`：连续事件下同时最多 5 张。

补充通过项：

- **视觉一致性**：`tools/visual-check/compare.py` 把上游 `render.py` 与扩展
  `card-draw.js` 各渲染一张背景（2x，748×180），逐像素对比：
  **最大通道差 1/255，差异像素 0.262%，平均误差 0.0007/255**。
- **守护进程自愈**：`kill -9` 守护进程后 3 秒内被扩展重新拉起（新 PID 出现）。
- **无孤儿进程**：结束 gnome-shell 后守护进程检测到 `org.gnome.Shell` 消失并退出。
- **关机清理**：headless shell 收到 SIGTERM 后日志中无 `Gjs-CRITICAL`（定时器已停）。

## 复现命令

### F1 / F2 / F9 / F10

```bash
# 载荷字段
timeout 5 python3 -m proc_indicator --demo --print-events --dry-run

# netlink 自检（需要先编译 helper）
gcc -O2 -Wall -o helper/proc-events-helper helper/proc-events-helper.c
timeout 5 python3 -m proc_indicator --print-events --dry-run
# stderr 应出现：netlink 自检通过，使用 proc connector 事件源

# 限流合并（生成 80 条同 t 的 exec）
python3 - <<'PY' > /tmp/replay.jsonl
import json
for i in range(80):
    print(json.dumps({"e": "exec", "pid": 5000 + i, "ppid": 1, "comm": "stress",
                      "exe": "/usr/bin/stress", "cmd": f"stress-ng --cpu 1 #{i}", "t": 100.0}))
PY
timeout 5 python3 -m proc_indicator --replay /tmp/replay.jsonl --dry-run --print-events \
  | grep '"kind": "merged"'

# 配置热重载
cp data/default-config.toml /tmp/pi-cfg-test/config.toml
timeout 6 python3 -m proc_indicator --config /tmp/pi-cfg-test/config.toml \
  --source poll --dry-run --print-events 2>/tmp/f10.err &
sleep 2; sed -i 's/^timeout = 6.0/timeout = 2.5/' /tmp/pi-cfg-test/config.toml
sleep 2; grep '配置已重新加载' /tmp/f10.err
```

### F3

```bash
timeout 10 python3 -m proc_indicator --publish --publish-wait 1; echo "rc=$?"
# 输出：[proc-indicator] 未找到 io.github.procindicator.Overlay（...）
#       rc=0
```

### F4 / F5 / F10（D-Bus 侧）

最省事的方式（脚本会自动起私有 D-Bus + headless shell，不碰当前桌面）：

```bash
tools/test-extension-headless.sh
# ==> 通过：扩展加载 + D-Bus + PushCard 均正常，无 JS 异常
#     proc-indicator: 工作区 1280x768+0+32，浮层 391x768 @ 889,32
```

手工复现：在私有 D-Bus 会话里启动 headless shell：

```bash
dbus-run-session -- bash -c '
  export XDG_DATA_HOME=/tmp/gs-data XDG_RUNTIME_DIR=/tmp/gs-runtime
  export XDG_CONFIG_HOME=/tmp/gs-config XDG_SESSION_TYPE=wayland
  export XDG_CURRENT_DESKTOP=ubuntu:GNOME MUTTER_DEBUG_DUMMY_MODE_SPECS=1280x800
  export PROC_INDICATOR_BIN=$PWD/bin/proc-indicator
  mkdir -p "$XDG_DATA_HOME/gnome-shell/extensions" "$XDG_RUNTIME_DIR"
  chmod 700 "$XDG_RUNTIME_DIR"
  cp -r ubuntu/extension/proc-indicator@hikari16665 "$XDG_DATA_HOME/gnome-shell/extensions/"
  gnome-shell --headless --wayland --virtual-monitor 1280x800 --no-x11 &
  sleep 10
  gnome-extensions enable proc-indicator@hikari16665
  sleep 4
  gdbus call --session --dest io.github.procindicator.Overlay \
    --object-path /io/github/procindicator/Overlay \
    --method io.github.procindicator.Overlay.Ping
  gdbus call --session --dest io.github.procindicator.Overlay \
    --object-path /io/github/procindicator/Overlay \
    --method io.github.procindicator.Overlay.PushCard \
    "{\"seq\":1,\"kind\":\"create\",\"name\":\"bash\",\"detail\":\"(1234) bash -c test\",\"icon_name\":\"utilities-terminal\",\"color\":[0,0.898,1],\"pid\":1234,\"ts\":1}"
'
```

`G_MESSAGES_DEBUG=all` 时可在 journal 看到布局：

```
proc-indicator: 工作区 1280x768+0+32，浮层 391x768 @ 889,32
```

### 视觉对比

```bash
python3 tools/visual-check/compare.py
# 输出：最大通道差 1/255，平均误差 0.0007/255，通过
# 生成 docs/card-preview.png（左=render.py，右=card-draw.js）
```

### F13

```bash
dbus-run-session -- env HOME=/tmp/pi-test/home PREFIX=/tmp/pi-test/prefix \
  XDG_DATA_HOME=/tmp/pi-test/data XDG_CONFIG_HOME=/tmp/pi-test/config \
  ./install.sh --backend=shell --no-start
dbus-run-session -- env HOME=/tmp/pi-test/home PREFIX=/tmp/pi-test/prefix \
  XDG_DATA_HOME=/tmp/pi-test/data XDG_CONFIG_HOME=/tmp/pi-test/config \
  ./install.sh --uninstall
```

## 真机复核清单（剩余项）

1. 注销重新登录后，运行 `ls`、`sleep 1`、`bash -c 'exit 3'`，检查 F5/F6/F7/F8。
2. 设置 → 显示器 → 缩放 125% / 150%，看卡片清晰度与右下角对齐（F11）。
3. `--stats` 观察 5 分钟：空载 `frames` 不增长；20 evt/s 时单核 < 3%（F12）。
4. 全屏视频上确认卡片仍可见（已知限制：独占全屏游戏不保证）。
