# 贡献指南

这个仓库是 `proc-indicator` 的 Ubuntu 26.04（GNOME 50 / Wayland）移植。
数据面沿用上游，显示面是新的 GNOME Shell 扩展。动手前请先读
[`docs/ubuntu-26.04-port.md`](docs/ubuntu-26.04-port.md)。

## 三条纪律

### 1. 数据面只允许“加接口”，不允许“改行为”

以下文件是项目最值钱的部分，已经在真机上踩过坑：

- `proc_indicator/pipeline.py`：fork+exec 40ms 合并、token bucket 限流、合并卡。
- `proc_indicator/sources.py`：netlink helper、非阻塞读取、2 秒自检、轮询回退。
- `proc_indicator/procinfo.py`：`/proc/pid/stat` 的 `rindex(")")` 解析、`starttime` 索引、
  `(deleted)` 后缀、kthread 三条件判定。

允许的改动：新增函数/参数/可选分支（例如 `config.py` 按发行版选黑名单、
`filters.py` 支持新的匹配字段）。
不允许的改动：调整合并窗口语义、改 token bucket 速率、改 `/proc` 字段索引、
在没有测试的情况下重写这些模块。

`filters.py` / `config.py` 的改动必须保证 Arch/KDE 行为不变。

### 2. 新后端只能从 `pipeline.py` 的 sink 接入

唯一接入点是 `EventPipeline` 构造时传入的 `sink(DisplayEvent)`（当前在
`pipeline.py:152` 附近触发）。GNOME 后端通过 `proc_indicator/publish.py` 的
`PublishSink.push` 接入：

```
EventPipeline(cfg, Filter(cfg), sink)  ->  sink(DisplayEvent)  ->  PublishSink.push
```

不要绕开 pipeline 另写一套事件处理、过滤或限流。要加字段就扩展 `DisplayEvent`
和 D-Bus 载荷，并在 `docs/ubuntu-26.04-port.md §4` 同步契约。

### 3. `render.py` 是规格，不是代码

`proc_indicator/render.py` 是霓虹视觉的唯一真源（30 层发光曲线、4 层贴边光圈、
渐变/光斑/内发光/左侧细条的顺序）。扩展侧对应的实现是
`ubuntu/extension/proc-indicator@hikari16665/card-draw.js`。

- 改视觉：先改 `render.py`，再逐行同步 `card-draw.js`，最后跑像素对比。
- 不允许只改 `card-draw.js` 让两边长歪。
- `window.py` / `x11util.py` / `cursor.py` 继续服务 GTK / KDE / X11 路径，不要为了 GNOME 删掉。

```bash
python3 tools/visual-check/compare.py
# 通过标准：最大通道差 ≤ 3/255，平均误差 ≤ 0.6/255
```

## 双栈共存

任何提交都必须保持 `--backend=gtk` 可用（`GDK_BACKEND=x11` 下也能跑）。
默认后端探测逻辑只在 F1–F13 全绿后才改。

## 提交顺序（建议按上游交接文档 §8）

1. `install.sh` apt 化 + P-1 文档 + 字体/黑名单
2. `publish.py` + `main.py` 拆 sink + `icons.resolve`
3. 扩展骨架 + D-Bus + 空卡片
4. `card-draw.js` 移植 `render.py` 全部绘制
5. 布局/动画/上限/悬停
6. 热重载、缩放、打包、README

每个提交都能独立验证，提交信息里写清“为什么”而不只是“改了什么”。

## 本地检查

```bash
python3 -m compileall -q proc_indicator
python3 -m proc_indicator --demo --print-events --dry-run     # F1：载荷字段
python3 -m proc_indicator --publish --publish-wait 1          # F3：无扩展时优雅退出
python3 tools/visual-check/compare.py                         # 视觉对比
tools/test-extension-headless.sh                              # 扩展加载/D-Bus 冒烟测试
for f in ubuntu/extension/proc-indicator@hikari16665/*.js; do
  cp "$f" /tmp/check.mjs && node --check /tmp/check.mjs || exit 1
done
```

扩展真机验证只能重新登录（Wayland 不支持热重载）。开发时可以用：

```bash
dbus-run-session -- gnome-shell --nested --wayland
# 另一个终端里：
gnome-extensions enable proc-indicator@hikari16665
journalctl --user -f -o cat /usr/bin/gnome-shell
```

## 扩展代码注意事项

- GNOME 50 + GJS 1.88，使用 ESM `import`，不要用旧式 `imports.*`。
- `St.DrawingArea` 的 `repaint` 只在创建/缩放变化时触发绘制；**禁止每帧
  `queue_repaint()`**（那等于每帧重画 30 层发光）。
- `St.DrawingArea` 内部按 `resource_scale` 建 buffer 并调用
  `cairo_surface_set_device_scale()`，所以 repaint 上下文**已经是逻辑像素**；
  直接画，不要再手动 `cr.scale()`（会双重缩放）。缩放变化时 shell 会自己重绘，
  扩展另外监听 `notify::scale-factor` 只是为了重排几何。
- 主 actor 必须是 `reactive: false`，子 actor 也不能吃输入，否则破坏点击穿透。
- 所有 GLib 定时器/信号在 `disable()`/`destroy()` 里必须清理；shell 关机时
  可能先销毁 actor 再调 `disable()`，访问已 dispose 的对象会刷 critical。
- D-Bus 是冻结契约：`PushCard` / `ApplyStyle` / `Ping`，服务名
  `io.github.procindicator.Overlay`，路径 `/io/github/procindicator/Overlay`。
