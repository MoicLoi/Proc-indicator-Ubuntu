# proc-indicator → Ubuntu 26.04 (Wayland) 移植交接文档

> 目标读者：在 Linux 实机上动手的人（不需要读过原仓库）。
> 上游代码基线：本仓库当前 `main`（Arch + KDE Plasma 版本）。
> 文档状态：方案已实现（Ubuntu 26.04 / GNOME 50）。验证记录见 `docs/validation.md`。
> 实现与原方案的两处偏差：绘制拆到 `card-draw.js`（便于和 `render.py` 做离线像素对比）；
> `--publish` 增加 `--dry-run`（不连 D-Bus 的载荷调试模式）。

---

## 0. 一页结论（TL;DR）

1. **能移植**，而且进程事件采集（netlink helper / `/proc`）、事件合并、限流、黑名单、配置热重载这一整套**一行都不用改**——它们跟显示层没有任何耦合。
2. **唯一真正的缺口是浮窗显示层**：上游靠 `wlr-layer-shell` 让窗口自己贴在屏幕右下角、置顶、点击穿透。**GNOME（Ubuntu 默认桌面）的 Mutter 不实现这个协议**，所以这条路线在 26.04 上直接不成立。
3. **更坏的消息**：Ubuntu 26.04 的 Ubuntu Desktop 会话**只剩 Wayland**（GNOME on Xorg 自 25.10 起被移除），所以「退回 Xorg 会话跑现成 X11 路径」这个零代码方案，在 26.04 默认桌面上也**不存在**了。
4. **因此结论是：必须新增一个 GNOME Shell 扩展**，把卡片的绘制搬进 gnome-shell 进程；Python 侧保留为纯数据源（`--publish` 模式，通过 D-Bus 推 JSON）。
5. 想让屏幕上**当天**就出现卡片，先做 **P-1 应急方案**（`GDK_BACKEND=x11` 走 XWayland + 现有 X11 路径），半天可验证，用来给正式方案兜底。
6. 正式方案工期估计：**3～4 个工作日**（Python 侧 0.5 天 / 扩展骨架 0.5 天 / 卡片绘制移植 1 天 / 布局动画悬停 1 天 / 打包联调 0.5 天）。

---

## 1. 目标环境事实（已核实，含出处）

| 项 | 值 | 影响 |
|---|---|---|
| 发行版 | Ubuntu 26.04 LTS "Resolute Raccoon" | — |
| 桌面 | **GNOME 50** | 扩展的 `shell-version` 填 `["50"]`；GJS 用 ESM `import` 语法 |
| 会话 | **Wayland only**（Xorg 会话已移除，仅 XWayland 兼容层保留） | X11 路径只能靠 `GDK_BACKEND=x11` 主动触发 |
| `gtk4-layer-shell` | 26.04 universe 有 `libgtk4-layer-shell0` / `gir1.2-gtk4layershell-1.0`（1.3.0） | 对 GNOME 无用（协议缺失），但对 **Kubuntu 26.04** 路线可用 |
| Python | 3.13/3.14（`tomllib` 内置） | `config.py` 不用改 |
| 内核 | ≥ 6.6（实测 `uname -r`） | 普通用户即可订阅 proc connector，**不需要 `setcap`** |
| 分数缩放 | **26.04 默认开启并优化** | 卡片绘制必须按 `scale_factor`（可能是 1.25/1.5）换算，不能假定整数 |

依据：
- Ubuntu 26.04 release notes（GNOME 50、Wayland-only 会话、"Fractional scaling is now enabled by default"）：https://documentation.ubuntu.com/release-notes/26.04/summary-for-lts-users/
- `gtk4-layer-shell` 在 Ubuntu 的发布历史（最早 24.10，26.04 为 1.3.0；**24.04 没有**）：https://launchpad.net/ubuntu/+source/gtk4-layer-shell/+publishinghistory
- Mutter 不支持 wlr-layer-shell 的旁证（第三方工具同款问题）：https://github.com/davatorium/rofi/discussions/2230

---

## 2. 上游代码盘点：谁要改、谁不要改

| 文件 | 作用 | 26.04 Wayland 下 |
|---|---|---|
| `helper/proc-events-helper.c` | netlink proc connector → JSON 行 | ✅ 原样编译（gcc 直接可用） |
| `proc_indicator/sources.py` | helper 子进程 / `fcntl` 非阻塞 / 轮询回退 | ✅ 不改 |
| `proc_indicator/procinfo.py` | `/proc` 解析、时长格式化 | ✅ 不改 |
| `proc_indicator/pipeline.py` | fork+exec 合并、限流、合并卡 | ✅ 不改（**这是资产，别动**） |
| `proc_indicator/filters.py` + `data/builtin-blacklist.toml` | 黑白名单 | ⚠️ 逻辑不改，**默认名单要换**（见 §6） |
| `proc_indicator/config.py` | TOML 默认值 + 用户合并 | ✅ 不改 |
| `proc_indicator/render.py` | cairo 霓虹卡片绘制 | 🔁 **要被移植**（Cairo→GJS，见 §5.4） |
| `proc_indicator/window.py` | layer-shell / X11 定位 + 动画 | ❌ Wayland 下不可用；**保留**给 KDE 后端 |
| `proc_indicator/x11util.py` | override-redirect / 移动 / raise | ✅ 保留（P-1 急用 + 其他桌面） |
| `proc_indicator/cursor.py` | KWin 脚本 / XQueryPointer | ❌ KWin 分支无效；X11 分支仅 P-1 可用；**GNOME 下改由扩展 `global.get_pointer()` 提供** |
| `proc_indicator/icons.py` | `.desktop` → 图标名 | ⚠️ 保留并**抽出一个 `resolve(proc_info)` 接口**给扩展用 |
| `proc_indicator/main.py` | 参数、GTK App、事件源装配 | ⚠️ 要拆：把事件源装配从 GTK 里解耦，加 `--publish` |
| `install.sh` | pacman 安装 + 自启 | ❌ 重写 apt 版 |
| `packaging/*.desktop` / `*.service` | 自启 | ⚠️ GNOME 下改为「扩展持有守护进程」，自启条目仅在 GTK 后端保留 |

> 关键判断：**`pipeline.py` 里 fork+exec 合并（40ms 窗口）和 token bucket 限流是这个项目最有价值的部分，移植时一行都不要碰**，只换 sink。

---

## 3. 架构决策

### 3.1 为什么不能靠"客户端自己定位"

Wayland 的 `xdg_toplevel` 协议里**没有位置字段**——窗口位置由合成器决定。上游能贴右下角，靠的是 `wlr-layer-shell` 这个**合成器侧扩展协议**：
`window.py:138 setup_layer_shell()` → `Layer.OVERLAY` + 右下上三边锚定 + `exclusive_zone=0` + 空 input region。
GNOME 不实现它，`Gtk4LayerShell.is_supported()` 返回 False，代码落到 `window.py:216 show()` 的普通窗口分支（`_on_realize` 里 `layer is None` 才尝试 X11 定位）：**跑到屏幕中央、抢焦点、挡住点击**。

在 GNOME 上唯一能达到"贴右下角 + 永不置顶 + 点击穿透 + 不抢焦点"的位置，是 **`Main.uiGroup` 里的一个 actor**（它根本不是窗口，是 shell 自己画的）。

### 3.2 三个候选，选一个

| 方案 | 做法 | 视觉保真 | 风险 | 结论 |
|---|---|---|---|---|
| **A. 扩展内绘制**（推荐） | 扩展用 `St.DrawingArea` + Cairo 重画卡片；图标用 `St.Icon`；文字用 `St.Label` markup；动画用 Clutter ease | 需人工对齐（1 天） | 低：不跨进程传像素，API 面小 | ✅ **P0 主方案** |
| B. Python 渲染 + 传位图 | `render.py` 不动，每帧 ARGB 经 memfd/D-Bus 传扩展，`Clutter.Image` 显示 | 100% 一致 | 高：`St.ImageContent`/Cogl 逐版本变动，跨进程像素与分数缩放易错 | 仅当 A 的视觉调不动时启用 |
| C. 换桌面 | Kubuntu 26.04（`gtk4-layer-shell` 现成）／Xfce、MATE、i3（仍可 Xorg） | 100% 一致 | 低 | ✅ 文档化为"降级模式"，不是主路径 |

**选 A。** 理由：A 把"渲染"和"事件"解耦后，Python 侧只负责"哪些进程、什么文字、什么图标"，正好是 `pipeline.py` 已经算好的东西；而 Cairo→Cairo 的移植是机械工作，不需要发明任何东西。

### 3.3 进程与数据流

```
 [内核 netlink] ──> helper(C) ──JSON行──> sources.py ──> pipeline.py ──> sink
                                                                          │
                                                       (新增 publish 后端) │
                                                                          ▼
                                              D-Bus: io.github.procindicator.Overlay
                                              method PushCard(s) / ApplyStyle(s)
                                                                          │
                                                                          ▼
   gnome-shell 进程内扩展: 主 actor(Main.uiGroup) ── 卡片 actor × N
       · 布局：贴 primaryMonitor 底部，自底向上堆叠
       · 动画：translation_x 滑入/滑出，opacity 渐隐
       · 悬停：global.get_pointer() + 命中测试 → translation_x 让开
       · 绘制：St.DrawingArea -> Cairo（移植 render.py 的发光/渐变）
```

要点：
- **扩展持有守护进程**：`extension.js` 在 `enable()` 里 `Gio.Subprocess` 起 `proc-indicator --publish`，`disable()` 里 kill。这样不需要 XDG autostart，也不依赖 `graphical-session.target`（GNOME 下不可靠）。
- 守护进程必须能**自愈**：扩展崩溃/重载后重新拉起；守护进程侧检测 `org.gnome.Shell` 消失即退出（避免孤儿进程）。
- 扩展未启用时，`--publish` 应**干净退出**（日志一句），让 `install.sh` 可以据此回退到 GTK 后端。

---

## 4. 接口契约（先冻结，双端并行开发）

### 4.1 D-Bus

扩展导出对象（**扩展是服务端，Python 是客户端**）：

```xml
<node>
  <interface name="io.github.procindicator.Overlay">
    <method name="PushCard">
      <arg type="s" name="payload" direction="in"/>   <!-- JSON -->
    </method>
    <method name="ApplyStyle">
      <arg type="s" name="payload" direction="in"/>   <!-- JSON -->
    </method>
    <method name="Ping">
      <arg type="s" name="version" direction="out"/>
    </method>
  </interface>
</node>
```

- 服务名 `io.github.procindicator.Overlay`，路径 `/io/github/procindicator/Overlay`。
- Python 侧用 `Gio.DBusProxy` 缓存调用；启动时 `Gio.bus_watch_name` 等名字出现；名字消失则退出（见 §3.3 自愈）。

### 4.2 `PushCard` 载荷

```json
{
  "seq": 17,
  "kind": "create",                       // create | exec | exit | merged
  "name": "bash",
  "detail": "(1234) bash -l",
  "icon_name": "utilities-terminal",      // 优先用；可能为空
  "icon_path": "",                        // 绝对路径，次选（.desktop 里的 Icon= 为绝对路径时）
  "color": [0.0, 0.898, 1.0],             // 已按 kind + create_cycle 算好
  "pid": 1234,
  "ts": 12345.678
}
```

> 颜色由 Python 侧算（`Style.color_for()` + `create_cycle` 轮换状态在 Python 里），扩展不做业务判断。
> `pipeline.py:152` 的 `sink(DisplayEvent(...))` 就是这个载荷的数据来源，**不要绕过它另写一套**。

### 4.3 `ApplyStyle` 载荷

```json
{
  "card_w": 340, "card_h": 56, "gap": 10, "radius": 6,
  "glow": 14, "glow_strength": 1.0, "bg_opacity": 0.78, "fill": 1.0,
  "icon_size": 32, "font": "Noto Sans CJK SC",
  "title_pt": 10.5, "detail_pt": 8.5,
  "margin_right": 10, "margin_bottom": 10, "monitor": -1,
  "colors": {"create": [0,0.898,1], "exit": [1,0.549,0.102], "exec": [0.839,0.361,1], "merged": [0.49,0.549,1]},
  "behavior": {
    "timeout": 6.0, "slide_in": 0.45, "slide_out": 0.45, "move": 0.25,
    "fade_out": 0.8, "max_cards": 5, "hover_avoid": true,
    "hover_shift": 260, "hover_duration": 0.22
  }
}
```

- `config.py` 的 `[appearance]/[behavior]/[colors]` 全部映射到这里，**扩展不解析 TOML**（GJS 没有 toml 库，也别为此引第三方）。
- 配置热重载仍由 Python 侧 `Gio.FileMonitor`（`main.py:166 on_changed`）负责，重载后重新 `ApplyStyle`。
- 显示器选择权在扩展（`Main.layoutManager`），`monitor: -1` 表示跟随主显示器/活动显示器。

---

## 5. 实施步骤

### 5.0 P-1：应急方案（半天，先让屏幕上出东西）

不改代码，验证 XWayland 路径是否足够好：

```bash
sudo apt install python3-gi python3-gi-cairo gir1.2-gtk-4.0 gir1.2-rsvg-2.0 \
                 libgtk-4-1 gcc libcap2-bin fonts-noto-cjk
git clone <repo> && cd proc-indicator
gcc -O2 -Wall -o helper/proc-events-helper helper/proc-events-helper.c
GDK_BACKEND=x11 python3 -m proc_indicator --backend x11 --stats
```

预期：右下角出卡片，点击穿透可用，滑入滑出正常。
已知缺陷（写进 README 的"已知限制"）：
- 是全屏应用的**同级窗口**，全屏视频/游戏上不保证可见；
- 悬停避让走 `XQueryPointer` 轮询（30Hz，仅当有卡片时），能用但不是最优；
- 分数缩放下 `x11_origin` 用整数 `scale_factor` 换算，1.25 缩放下位置可能有 1～2px 漂移（`window.py:211`）。

> 目的：给正式方案一个"随时可退"的地板，同时**当天就能给用户看效果**。

### 5.1 P0-A：环境与骨架

```bash
sudo apt install gnome-shell gnome-shell-extensions \
                 python3-gi python3-gi-cairo gir1.2-gtk-4.0 gir1.2-rsvg-2.0 \
                 libgtk-4-1 gcc libcap2-bin fonts-noto-cjk gettext
gnome-shell --version        # 必须 >= 50
```

扩展目录（新增，与 GTK 后端并存）：

```
ubuntu/extension/proc-indicator@hikari16665/
├── metadata.json
├── extension.js        # 生命周期、D-Bus 导出、守护进程 spawn
├── dbus.js             # PushCard / ApplyStyle 分发
├── overlay.js          # 主 actor、布局、动画、悬停命中
├── card.js             # 单张卡片 actor（St.Icon + St.Label）
├── card-draw.js        # Cairo 绘制（移植 render.py，可离线渲染）
├── daemon.js           # spawn / kill / 自愈
└── stylesheet.css      # 仅字体、字号等无需 Cairo 的项
```

`metadata.json`：

```json
{
  "uuid": "proc-indicator@hikari16665",
  "name": "Proc Indicator",
  "description": "在屏幕右下角用霓虹卡片显示进程创建/退出",
  "shell-version": ["50"],
  "version": 1
}
```

验收：`gnome-extensions pack` 无错；`gnome-extensions enable proc-indicator@hikari16665` 后 `journalctl --user -f -o cat /usr/bin/gnome-shell` 无异常。

### 5.2 P0-B：Python 侧改造（最小侵入）

目标：**只加文件、只加分支，不动 pipeline**。

1. 新增 `proc_indicator/publish.py`
   - `class PublishSink`：持有 `Gio.DBusProxy`（`io.github.procindicator.Overlay`），`push(display_event, style)` 序列化成 §4.2 JSON 调用 `PushCard`。
   - `class NameWatch`：`Gio.bus_watch_name`，名字消失 → `main_loop.quit()`。
   - `apply_style(cfg)`：把 `Config` 映射成 §4.3 JSON。
2. `main.py`
   - 加 `--publish`。
   - 把 `on_activate()` 里的"事件源装配"抽成 `def build_source(args, cfg, sink)`，GTK 路径与 publish 路径共用（现在这段是内联的，`main.py:114-151`）。
   - publish 模式**完全不初始化 `Gtk.Application`**，用 `GLib.MainLoop`；`sink` 换成 `PublishSink`。
   - 保留 `--print-events`（`main.py:106`）作为无需 shell 的调试出口——这是排查"是数据问题还是绘制问题"的分水岭。
3. `icons.py`
   - 新增 `def resolve(proc_info) -> tuple[str, str]`（返回 `(icon_name, icon_path)`），复用现有 `DesktopIndex` 与 `IconCache` 的查找顺序；**publish 模式下不需要真正解码位图**，所以 `_load_svg`/`_load_texture` 不会进热路径。
4. `render.py` / `window.py` / `x11util.py` / `cursor.py`：**不动**（KDE / X11 / 其他桌面仍用）。

验收：

```bash
# 用假数据灌满界面前，先确认载荷正确
python3 -m proc_indicator --demo --print-events --publish
```

应看到每行一个 JSON，字段与 §4.2 一致；无扩展时有明确的 `未找到 io.github.procindicator.Overlay` 日志并退出码 0。

### 5.3 P0-C：扩展骨架 + 布局 + 动画

`overlay.js` 关键点（**逐条过来，别自由发挥**）：

```js
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// 1) 主 actor 挂 Main.uiGroup —— 不是窗口，天然置顶、穿透点击
this._root = new St.Widget({
    reactive: false,          // 关键：不吃输入，点击穿透
    can_focus: false,
    clip_to_allocation: false,
    width: this._style.card_w + 2 * this._pad,
    height: 600,              // 由 layout 时按工作区高度重算
});
Main.uiGroup.add_child(this._root);

// 2) 定位：贴主显示器底部
const mon = Main.layoutManager.primaryMonitor;
const wa  = Main.layoutManager.getWorkAreaForMonitor(
                Main.layoutManager.primaryIndex);
this._root.set_position(
    wa.x + wa.width - this._root.width - this._style.margin_right,
    wa.y);
```

- 工作区高度随面板/多显示器变化：监听 `Main.layoutManager.connect('monitors-changed', …)` 与 `'workareas-changed'` 重算。
- 卡片 actor 用 `Clutter.Actor`（`reactive:false`）包裹 `St.DrawingArea` + `St.Icon` + 两个 `St.Label`，或直接在 `DrawingArea` 里把文字一起画（见 §5.4 的选择）。
- 动画：`actor.ease({ translation_x, opacity, duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })`，曲线对应 `window.py` 里的 `ease_out_cubic / ease_out_back / ease_in_cubic`。
- **必须**尊重"减少动效"：`St.Settings.get().enable_animations === false` 时把所有 duration 设 0。
- 上限与渐隐：`max_cards` 超出时**最旧**的 `ease({opacity:0})`；到时的是 `translation_x` 向右滑出——两者的区别在 `window.py:309-313` 里有明确注释，别搞混。

### 5.4 P0-D：把 render.py 搬到 card.js（最耗时的部分）

`render.py` 的绘制顺序（**照抄这个顺序，视觉才对**）：

| 步骤 | render.py | 扩展里的写法 |
|---|---|---|
| 1. 外发光 | `draw_glow()` 30 层描边 + 4 层贴边光圈 | `St.DrawingArea.repaint` 里同一套循环，Cairo 一模一样 |
| 2. 深色底 + 渐变 | `LinearGradient` 0.78 透明度 | 同 |
| 3. 主题色填充 | `fill` 三档 `LinearGradient` | 同 |
| 4. 左侧光斑 | `RadialGradient` | 同 |
| 5. 文字区压暗 / 顶部高光 / 内发光 / 左侧细条 / 1px 边 | 同 | 同 |
| 6. 图标 | `cr.set_source_surface(icon_surface)` | 改用 `St.Icon` 子 actor（`icon_name` 或 `Gio.icon_new_for_string(path)`），省掉位图解码 |
| 7. 两行文字 | Pango layout + markup + 描边/阴影 | `St.Label` + `clutter_text.set_markup()`，阴影用 Clutter 的 `shadow-*` 属性；或仍在 Cairo 里用 Pango（GJS 可 `import PangoCairo from 'gi://PangoCairo'`） |

两个实现选择：
- **推荐**：外框/发光/底色用 Cairo（`St.DrawingArea`），图标用 `St.Icon`，文字用 `St.Label`。好处是字体走 shell 的主题与缩放，中文渲染与系统一致。
- 备选：整张卡全在 Cairo 里画（含文字），最接近原版，但 Pango 字体描述要自己拼，且 `St.DrawingArea` 的坐标是**物理像素**，要 `cr.scale(scale, scale)`。

关于 Cairo 的取用（GJS 50 需实测，两种写法留一种）：

```js
import Cairo from 'gi://cairo';          // 首选；若报错，改用 imports.cairo
area.connect('repaint', (a, cr) => { /* ... */ });
area.queue_repaint();
```

> Cairo 的坐标/缩放：实现时核实了 GNOME 50 的 `st-drawing-area.c`——它在
> `allocate` 里记录逻辑尺寸，按 `resource_scale` 创建 buffer 并调用
> `cairo_surface_set_device_scale()`，因此 repaint 上下文**已经是逻辑像素**。
> 直接按逻辑坐标绘制即可，不要手动 `cr.scale(scale_factor)`（会双重缩放）。
> 仍需监听 `notify::scale-factor` 重排几何并让卡片重绘。
> **26.04 默认开启分数缩放，sf 可能是 1.25/1.5，不要假定整数。**

性能约束（硬指标，务必自测）：
- 卡片是**静态 surface 缓存**，只在创建时画一次；动画期间只改 `translation_x` / `opacity`（原版就是这么做的，`render.py` 头注释写明了）。
- `St.DrawingArea` 的 `queue_repaint()` **禁止**在每帧调用（那等于每帧重画发光）。做法：把画好的内容放进 `Clutter.Image`/`CachedImage`，或者让 `DrawingArea` 只在 style 变化时重绘、位置靠 `set_translation`。
- 目标：空载 CPU ≈ 0；每 20 事件/秒时单核 < 3%（对照上游 `--stats` 的 frames 计数）。

### 5.5 P0-E：悬停避让（GNOME 下反而更简单）

```js
// 只在有卡片时挂一个低频定时器（~33ms），无卡片立刻移除
const [x, y] = global.get_pointer();
// 命中测试用卡片"原位"（不含避让偏移），与原版 window.py:258 的注释同理：
// 否则卡片让开后光标仍在原位，会来回抖
```

- `hover_avoid=false` 或 `enable_animations=false` 时直接不挂定时器。
- 让开距离 `hover_shift`、时长 `hover_duration` 走 `ApplyStyle`。
- 与原版差异：不再需要 KWin D-Bus 脚本，也不再需要 `cursor_source` 配置项（GNOME 下恒为 "shell"）。

### 5.6 P0-F：`install.sh` apt 版

包名映射（Arch → Ubuntu 26.04）：

| pacman | apt |
|---|---|
| `python` | `python3` |
| `python-gobject` | `python3-gi` |
| `python-cairo` | `python3-gi-cairo`（+ `python3-cairo` 视需要） |
| `gtk4` | `libgtk-4-1` |
| — | `gir1.2-gtk-4.0` |
| `librsvg` | `gir1.2-rsvg-2.0`（+ `librsvg2-2`） |
| `gtk4-layer-shell` | `libgtk4-layer-shell0` + `gir1.2-gtk4layershell-1.0`（**仅 24.10+；KDE 后端才需要**） |
| `gcc` | `gcc` |
| `libcap` | `libcap2-bin`（`setcap`/`getcap`；26.04 用不到，22.04 才需要） |
| — | `fonts-noto-cjk`（**必须**，否则"创建/退出"是豆腐块） |

安装脚本新增后端选择：

```
./install.sh                  # 自动探测：GNOME+Wayland → 扩展；否则 → GTK
./install.sh --backend=shell  # 强制装扩展
./install.sh --backend=gtk    # 强制装 GTK 程序（KDE/Xfce/MATE/i3）
./install.sh --deps           # 换成 apt
```

扩展安装动作：

```bash
DEST="$HOME/.local/share/gnome-shell/extensions/proc-indicator@hikari16665"
rm -rf "$DEST"; cp -r ubuntu/extension/proc-indicator@hikari16665 "$DEST"
glib-compile-schemas "$DEST/schemas" 2>/dev/null || true
gnome-extensions enable proc-indicator@hikari16665
# 必须提示用户：Wayland 下扩展只能重新登录后生效
```

`--uninstall` 增加：`gnome-extensions disable …` + 删目录；`--purge` 仍删 `~/.config/proc-indicator`。

### 5.7 P1：本地化收尾

- `data/builtin-blacklist.toml`：新建 `data/builtin-blacklist-ubuntu.toml`，`config.py` 按 `distro` 选（或用 `/etc/os-release` 的 `ID`）；GNOME 版至少包含：
  `gnome-shell`、`Xwayland`、`gjs`、`gnome-settings-daemon`、`gsd-*`、`localsearch-*`（26.04 里 Tracker 已改名 LocalSearch）、`evolution-*`、`snapd`、`snap-confine`、`whoopsie`、`apport`、`update-notifier`、`systemd-oomd`、`packagekitd`；
  路径规则加 `/usr/libexec/*`、`/snap/*`、`/usr/lib/x86_64-linux-gnu/libexec/*`（Ubuntu 的 helper 在 `libexec`，Arch 在 `lib`）。
- `data/default-config.toml`：`font = "Noto Sans CJK SC"`；`icon_theme = ""`（跟随 Yaru）；注释里 "KDE/Arch" 字样改掉；新增 `[shell]` 段说明 GNOME 后端下 `cursor_source` 无效。
- `README.md`：新增"Ubuntu 26.04"一节 + "已知限制"（扩展需重新登录、全屏应用下可见性、P-1 应急路径）。

---

## 6. 风险清单（按踩坑概率排序）

| # | 风险 | 症状 | 对策 |
|---|---|---|---|
| 1 | **Mutter 无 layer-shell**（已确认） | 现成二进制在 GNOME 上跑到屏幕中央、抢焦点 | 这就是本文档存在的理由：走扩展；`--backend wayland` 在 GNOME 下应直接报错并提示 |
| 2 | **26.04 无 Xorg 会话** | "退回 Xorg"方案消失 | P-1 用 `GDK_BACKEND=x11`；正式方案不依赖 X11 |
| 3 | **分数缩放默认开启** | 卡片模糊 / 位置偏 1～2px / 发光边缘发毛 | 全部按 `scale_factor` 换算，监听 `notify::scale-factor`；实测 1.25、1.5、2.0 三档 |
| 4 | GJS API 逐版本变动（`St.ImageContent`、Cogl 拆分、`imports.cairo`） | 扩展加载报 undefined | 方案 A 刻意只用 `St.DrawingArea`/`St.Icon`/`St.Label`/Clutter 动画这些稳定面；出问题优先选它而非传位图 |
| 5 | 扩展在 Wayland 下不能热重载 | 改代码没反应 | 开发用 `dbus-run-session -- gnome-shell --nested --wayland` 嵌套会话；正式验证一律"注销再登录" |
| 6 | 守护进程成为孤儿 | 注销后残留 `proc-indicator` 进程占 CPU | 扩展 `disable()` 与 `destroy()` 都要 kill；Python 侧 `bus_watch_name` 监听 `org.gnome.Shell` 消失即退 |
| 7 | 每帧重画发光导致 CPU 飙升 | 风扇转、`--stats` 里 frames 持续增长 | 卡片 surface 缓存 + 动画只改 `translation_x`/`opacity`（原版设计，见 `render.py` 头注释） |
| 8 | 黑白名单不匹配 | GNOME 下满屏 `gsd-*`、`gjs` 刷屏 | §5.7；`use_builtin=false` 作为用户逃生口 |
| 9 | 内核 < 6.6 的机器上跑（不该发生，但要防） | 卡片显示"退出代码未知" | 保留 `--setcap` 分支；26.04 上只打印一行提示 |
| 10 | 扩展商店/审计 | 手动装的扩展被标"不受信任" | 本地 `~/.local/share` 安装不触发；如需分发再打 zip |

---

## 7. 验收测试计划

| 编号 | 项 | 命令/操作 | 通过标准 |
|---|---|---|---|
| F1 | 数据源 | `python3 -m proc_indicator --publish --print-events` | 每行 JSON 符合 §4.2；退出码 0 |
| F2 | netlink 自检 | 同上，看 stderr | 出现 `netlink 自检通过`（对照 `sources.py:156`） |
| F3 | 无 shell 优雅降级 | 停用扩展后运行 | 一句日志 + 退出码 0，不抛栈 |
| F4 | 扩展加载 | `gnome-extensions enable …` + 重新登录 | 无 JS 异常；`Main.uiGroup` 里有 actor |
| F5 | 位置 | 跑 `ls` / `sleep 1` | 贴右下角、面板之上、不遮任务栏（`margin_bottom` 生效） |
| F6 | 点击穿透 | 卡片覆盖处点一下终端 | 焦点不变、点击落到下面的窗口 |
| F7 | 悬停避让 | 光标移到卡片上 | 卡片向右让开 260px，移开回位，不抖动 |
| F8 | 上限 | `for i in $(seq 30); do true; done` | 最多 5 张，最旧的渐隐而非滑出 |
| F9 | 限流合并 | 高频循环 | 出现"合并"卡，不刷屏 |
| F10 | 配置热重载 | 改 `config.toml` 的 `timeout`/`colors` | 0.3s 内生效，无需重启 |
| F11 | 分数缩放 | 设置里切 125%/150% | 位置与清晰度正常 |
| F12 | 性能 | `--stats` 观察 5 分钟 | 空载 frames 不增长；20 evt/s 时 CPU < 3% |
| F13 | 卸载 | `./install.sh --uninstall` | 扩展禁用、进程停止、无残留 |

调试三板斧：

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell   # 扩展报错
dbus-monitor "interface='io.github.procindicator.Overlay'"   # 载荷
dbus-run-session -- gnome-shell --nested --wayland  # 嵌套调试（改代码免注销）
```

---

## 8. 工作量与提交顺序

| 提交 | 内容 | 估时 | 可独立验证 |
|---|---|---|---|
| 1 | `install.sh` apt 化 + P-1 文档 + 字体/黑名单 | 0.5d | F1/F2/F13 |
| 2 | `publish.py` + `main.py` 拆 sink + `icons.resolve` | 0.5d | F1/F3 |
| 3 | 扩展骨架 + D-Bus + 空卡片（只画个矩形） | 0.5d | F4/F5 |
| 4 | `card.js` 移植 `render.py` 全部绘制 | 1d | 视觉对照 `docs/preview.gif` |
| 5 | 布局/动画/上限/悬停 | 1d | F6/F7/F8/F9 |
| 6 | 热重载、缩放、打包、README | 0.5d | F10/F11/F12 |

> 建议每步都保持 `--backend=gtk` 可用，**双栈共存**，直到 F1–F13 全绿再改默认探测逻辑。

---

## 9. 留给你决定的四件事

1. **扩展 uuid 命名**：文档用 `proc-indicator@hikari16665`（跟上游作者名），要不要换成你自己的？
2. **是否保留 GTK 后端**：保留 = 一份代码同时支持 KDE / Xfce / MATE / i3；放弃 = 少 1000 行维护，但 Kubuntu 用户就没了。建议保留（代码已经在那儿了，是纯增量）。
3. **文字用 `St.Label` 还是 Cairo/Pango**：前者更省事、更贴合系统字体；后者更像原版（含描边/投影）。建议先 `St.Label`，视觉差再退回 Cairo。
4. **图标来源**：`St.Icon(icon_name)` 依赖 Yaru 主题名命中率。如果发现大量进程回退到通用图标，可以改为 Python 侧解析 `.desktop` 后传**绝对路径**（`icons.py` 已经有 `_load_path` 的能力，抽出来即可）。

---

## 10. 附录

### 10.1 一句话原理（写在 commit message 里用）

> Wayland 下客户端不能自定位，所以浮窗必须由合成器（gnome-shell）绘制；Python 侧退化为纯数据源，通过 D-Bus 推送卡片载荷；`wlr-layer-shell` 只在 KDE/wlroots 系合成器上可用。

### 10.2 参考

- Ubuntu 26.04 release notes（GNOME 50 / Wayland-only / 分数缩放默认开启）
  https://documentation.ubuntu.com/release-notes/26.04/summary-for-lts-users/
- Ubuntu 25.10 移除 GNOME on Xorg 的公告
  https://discourse.ubuntu.com/t/ubuntu-25-10-drops-support-for-gnome-on-xorg/62538
- `gtk4-layer-shell` Ubuntu 发布历史（24.04 无包，26.04 = 1.3.0）
  https://launchpad.net/ubuntu/+source/gtk4-layer-shell/+publishinghistory
- Mutter 不支持 layer-shell 的同类问题（rofi）
  https://github.com/davatorium/rofi/discussions/2230
- 上游仓库
  https://github.com/Hikari16665/proc-indicator

### 10.3 上游关键行号索引（移植时对照，行号基于交接时的 `main`）

| 位置 | 内容 |
|---|---|
| `proc_indicator/window.py:138` | `setup_layer_shell()`：OVERLAY/锚定/exclusive_zone |
| `proc_indicator/window.py:216` | `show()`：layer-shell 与普通窗口的分岔（GNOME 下走 else 分支） |
| `proc_indicator/window.py:158` | `_on_realize`：仅当 `layer is None` 才尝试 X11 定位 |
| `proc_indicator/window.py:288` | `_target_y()`：自底向上堆叠公式 |
| `proc_indicator/window.py:309` | 超限渐隐 vs 到时滑出的区别 |
| `proc_indicator/window.py:258` | 悬停命中测试用"原位"的原因（防抖） |
| `proc_indicator/render.py:70` | `draw_glow()`：外发光层数与透明度公式 |
| `proc_indicator/render.py:99` | `render_card()`：完整绘制顺序 |
| `proc_indicator/pipeline.py:152` | `sink(DisplayEvent)`：新后端的唯一接入点 |
| `proc_indicator/main.py:114` | 事件源装配（要抽成函数的地方） |
| `proc_indicator/sources.py:156` | netlink 自检通过日志（F2 验收） |
