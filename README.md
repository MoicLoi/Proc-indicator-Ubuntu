# proc-indicator

在屏幕右下角用带霓虹发光的半透明卡片，实时显示有哪些进程被创建或退出。

上游项目是 Arch + KDE 版本；本仓库是 **Ubuntu 26.04 LTS（GNOME 50 / Wayland）移植版**，
同时保留原 GTK 后端，KDE / Xfce / MATE / i3 等桌面仍可照常使用。

![Ubuntu 26.04 / GNOME 50 下的实际效果](docs/card-live.png)

> 截图来自 `tools/test-extension-headless.sh` 的 headless GNOME Shell 会话（1280×800）。

## 它能做什么

- 卡片出现在屏幕右下角、任务栏/面板上方，从右侧滑入，停留几秒后向右滑出。
- **青色**表示进程被创建，**橙色**表示进程退出；已有进程执行新程序时是紫色；
  短时间内事件太多时会合并成一张蓝紫色提示卡。
- 点击可以穿过卡片落到下面的窗口，也不抢输入焦点。
- 鼠标移到某张卡片上时，这张卡片向右让开，移开后再回来，避免挡住内容。
- 同时最多显示 5 张（可改）。超过上限时最旧的卡片渐隐消失；正常到时的卡片向右滑出。

## 支持的环境

| 桌面 | 会话 | 后端 | 说明 |
|---|---|---|---|
| **Ubuntu 26.04 LTS（GNOME 50）** | Wayland（唯一会话） | GNOME Shell 扩展 | 默认路径，卡片画在 gnome-shell 进程内 |
| Kubuntu 26.04 | Wayland / X11 | GTK 浮窗 | 需要 `gtk4-layer-shell`（26.04 universe 有） |
| Xfce / MATE / i3 | X11 | GTK 浮窗 | 走 X11 override-redirect 定位 |
| Arch / KDE（上游环境） | Wayland / X11 | GTK 浮窗 | 与原版一致 |

> 为什么 GNOME 下不能继续用 GTK 浮窗：Wayland 的 `xdg_toplevel` 没有位置字段，
> 上游靠 `wlr-layer-shell` 贴右下角，而 Mutter 不实现这个协议。GNOME 下唯一能做到
> “贴边 + 置顶 + 点击穿透 + 不抢焦点”的位置，是 `Main.uiGroup` 里的一个 actor。

## 架构

```
 [内核 netlink] ──> helper(C) ──JSON行──> sources.py ──> pipeline.py ──> sink
                                                                        │
                                              ┌─────────────────────────┴──────────────────────┐
                                              ▼                                                ▼
                              GTK 后端（render.py + window.py）              publish 后端（--publish）
                              本进程直接画浮窗                                  D-Bus: io.github.procindicator.Overlay
                                                                                          │
                                                                                          ▼
                                                                   gnome-shell 进程内扩展
                                                                   ├─ overlay.js  布局/动画/悬停
                                                                   ├─ card.js     St.DrawingArea + Cairo
                                                                   └─ card-draw.js 逐行移植 render.py
```

- **数据面一行没改**：`pipeline.py`（fork+exec 40ms 合并、token bucket 限流）、
  `sources.py`（netlink 自检 + 轮询回退）、`procinfo.py`、`filters.py`、`config.py`。
- Python 侧只加了两样东西：`publish.py`（D-Bus 客户端/载荷）和 `icons.resolve()`
  （返回图标名/路径，不解码位图）。
- `render.py` 仍是**唯一视觉规格**，扩展的 `card-draw.js` 与它逐层对应；
  `tools/visual-check` 会对两边离屏渲染结果做像素对比。

## 安装（Ubuntu 26.04）

```bash
git clone <this-repo> && cd proc-indicator
./install.sh --deps        # apt 安装依赖（需要 sudo 密码），然后自动选择后端
```

`install.sh` 会：

1. 探测桌面：GNOME + Wayland → GNOME Shell 扩展；否则 → GTK 浮窗。
2. 把程序装到 `~/.local/share/proc-indicator`，启动脚本装到 `~/.local/bin/proc-indicator`。
3. 用 gcc 编译 netlink helper（内核 ≥ 6.6 不需要 setcap）。
4. 生成 `~/.config/proc-indicator/config.toml`。
5. GNOME 后端：把扩展装到
   `~/.local/share/gnome-shell/extensions/proc-indicator@hikari16665` 并启用；
   由扩展在 `enable()` 时拉起 `proc-indicator --publish`，`disable()` 时杀掉。

**首次安装后请注销再登录**：Wayland 下扩展代码只在登录时加载，`gnome-extensions enable`
只是写启用状态。重新登录后，面板右下角运行任意命令即可看到卡片。

### 后端选择

```bash
./install.sh                  # 自动探测
./install.sh --backend=shell  # 强制 GNOME Shell 扩展
./install.sh --backend=gtk    # 强制 GTK 浮窗（KDE / Xfce / MATE / i3）
./install.sh --deps           # 只装依赖（apt）
./install.sh --no-start       # 装完不立即启动
./install.sh --systemd        # 仅 GTK：用 systemd --user 自启
./install.sh --setcap         # 内核 < 6.6 时给 helper 提权
```

### P-1 应急路径（不装扩展，当天先看到效果）

```bash
GDK_BACKEND=x11 python3 -m proc_indicator --backend x11 --stats
```

已知缺陷：是全屏应用的同级窗口，全屏视频/游戏上不保证可见；分数缩放下位置可能有
1～2px 漂移；悬停避让走 `XQueryPointer` 轮询（30Hz，仅当有卡片时）。

## 启动、停止和确认

安装完成后一般已经在运行。手动控制：

```bash
proc-indicator                      # GTK 后端（非 GNOME，或 GDK_BACKEND=x11）
proc-indicator --publish            # 只做数据源，卡片交给 GNOME 扩展画
proc-indicator --publish --dry-run --print-events   # 不连 D-Bus，只打印载荷（调试用）
pkill -x proc-indicator             # 停止
```

GNOME 扩展：

```bash
gnome-extensions info proc-indicator@hikari16665
gnome-extensions disable proc-indicator@hikari16665
gnome-extensions enable  proc-indicator@hikari16665
journalctl --user -f -o cat /usr/bin/gnome-shell    # 看扩展报错
```

想确认数据面是否正常：

```bash
python3 -m proc_indicator --print-events --dry-run
# 出现 netlink 自检通过 → 用的是 proc connector（能拿退出码、不漏短命进程）
# 回退到轮询 /proc → 没有权限/找不到 helper，功能仍可用但会漏事件
```

## 配置

配置文件：`~/.config/proc-indicator/config.toml`。保存后约 0.3 秒自动重载，无需重启；
GNOME 后端会通过 `ApplyStyle` 把新样式下发给扩展。

```toml
[behavior]
timeout = 6.0          # 卡片停留秒数
max_cards = 5          # 同时最多几张，超出时最旧的渐隐
hover_avoid = true     # 鼠标移上去时向右让开
max_events_per_second = 20

[appearance]
card_width = 340
glow_size = 14
font = "Noto Sans CJK SC"   # Ubuntu 需要 fonts-noto-cjk，否则中文是豆腐块
margin_bottom = 10

[colors]
create = "#00e5ff"     # 创建：青色
exit   = "#ff8c1a"     # 退出：橙色
exec   = "#d65cff"     # 执行新程序：紫色
merged = "#7d8cff"     # 限流合并
```

扩展只认 Python 下发的 JSON（不解析 TOML）。`[shell]` 段是 GNOME 后端的说明，
其中 `cursor_source` 在 GNOME 下无效——悬停位置恒由 `global.get_pointer()` 提供。

## 黑名单

`[blacklist] use_builtin = true` 时，Ubuntu 会自动使用
`data/builtin-blacklist-ubuntu.toml`（GNOME 服务、snapd、LocalSearch、Ubuntu Pro 等），
其他发行版仍用上游的 `builtin-blacklist.toml`。规则：

```toml
[blacklist]
names    = ["awk", "passt*", "ps"]      # 精确名走 set，含通配符走 glob
paths    = ["/usr/libexec/*", "/snap/*"]
cmdlines = ["*--type=renderer*"]
```

白名单优先于黑名单。完整字段见 `data/default-config.toml` 注释。

## 调试

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell          # 扩展 JS 报错
dbus-monitor "interface='io.github.procindicator.Overlay'" # 看卡片/样式载荷
python3 -m proc_indicator --demo --print-events --dry-run  # 假数据，不依赖桌面
dbus-run-session -- gnome-shell --nested --wayland         # 嵌套会话调扩展（免注销）
tools/test-extension-headless.sh                          # 无头冒烟测试（不碰当前桌面）
```

视觉对比（离线，不需要桌面）：

```bash
python3 tools/visual-check/compare.py
# 左=上游 render.py，右=扩展 card-draw.js；输出 docs/card-preview.png
```

![像素对比：左=上游 render.py，右=扩展 card-draw.js](docs/card-preview.png)

## 已知限制

1. **扩展需重新登录**：Wayland 下不能热重载扩展代码，改 `ubuntu/extension/**` 后必须注销。
2. **全屏应用**：卡片是 shell 的 actor，普通窗口和全屏视频上可见；独占全屏游戏/DRM 模式不保证。
3. **分数缩放**：绘制按 `scale_factor` 重画（不是拉伸），1.25/1.5/2.0 都已按此设计；
   但 `St.DrawingArea` 的 surface 是设备像素，缩放切换瞬间可能闪一帧。
4. **KDE Wayland**：仍依赖 `gtk4-layer-shell`；24.04 没有这个包。
5. **悬停避让**：GNOME 下用 33ms 轮询 `global.get_pointer()`，只在有卡片时挂定时器；
   无卡片时立刻移除，空载不耗 CPU。
6. **扩展未发布到 extensions.gnome.org**：本地安装，不需要签名；如需分发再打包 zip。

## 卸载

```bash
./install.sh --uninstall          # 禁用/删除扩展、停止进程、删程序
./install.sh --uninstall --purge  # 同时删除 ~/.config/proc-indicator
```

## 开发

目录结构：

```
proc_indicator/                    # 数据面 + GTK 后端（pipeline/sources/procinfo/filters 不许改行为）
ubuntu/extension/proc-indicator@hikari16665/
├── metadata.json
├── extension.js                  # 生命周期、D-Bus 导出、守护进程 spawn
├── dbus.js                       # PushCard / ApplyStyle / Ping
├── overlay.js                    # 主 actor、布局、动画、悬停命中
├── card.js                       # 单卡 actor（St.Icon + St.Label）
├── card-draw.js                  # Cairo 绘制（render.py 的逐行移植，唯一视觉规格）
├── daemon.js                     # spawn / kill / 自愈
└── stylesheet.css
tools/visual-check/                # render.py ↔ card-draw.js 像素对比
data/builtin-blacklist-ubuntu.toml
docs/ubuntu-26.04-port.md          # 移植方案与验收清单（F1-F13）
CONTRIBUTING.md                    # 三条纪律，动手前先读
```

提交前自检：

```bash
python3 -m compileall -q proc_indicator
python3 -m proc_indicator --demo --print-events --dry-run   # 载荷字段
python3 tools/visual-check/compare.py                       # 视觉不漂移
for f in ubuntu/extension/proc-indicator@hikari16665/*.js; do
  cp "$f" /tmp/x.mjs && node --check /tmp/x.mjs || exit 1
done
```

## 许可

MIT，见 [LICENSE](LICENSE)。上游：<https://github.com/Hikari16665/proc-indicator>。
