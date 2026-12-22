# EchoMusic · B站直播点歌 — Design System (`DESIGN.md`)

## 核心设计方向：编辑式极简（Editorial Minimalism · 发烧级唱片编辑风）

以高端唱片画廊与音频鉴赏软件（锚点：Qobuz）为单一设计母题，彻底抛弃传统后台仪表盘式的圆角卡片堆叠。界面以纯净中性黑白灰退居幕后，让**大尺幅方正专辑封面、清晰曲目排版与音乐原生播控**成为绝对视觉中心。

## 色彩体系（95% 纯中性黑白灰 + 封面承载色彩）

所有基础表面与文字均直接继承 EchoMusic 宿主变量（`--color-bg-main`、`--color-text-main`），自动适配深色与浅色皮肤：

- **中性表面与描边**：
  - 画布底色：透明（完全融入宿主背景）
  - 唯一微抬升浮层（`--em-elevated`）：`color-mix(in srgb, currentColor 4.2%, var(--em-bg))`（用于直播间连接底座与按需展开抽屉）
  - 列表悬停轻层（`--em-hover`）：`color-mix(in srgb, currentColor 4.8%, transparent)`
  - 隐性分割线（`--em-border`）：`color-mix(in srgb, currentColor 9.5%, transparent)`
  - 控件边框（`--em-border-strong`）：`color-mix(in srgb, currentColor 19%, transparent)`
- **文字层级**：
  - 主墨色（`--em-ink`）：`var(--color-text-main, #eceef2)`
  - 次级墨色（`--em-muted`）：`color-mix(in srgb, currentColor 56%, transparent)`
  - 弱辅助墨色（`--em-subtle`）：`color-mix(in srgb, currentColor 38%, transparent)`
- **主操作与功能强调色**：
  - **高对比反色主控**（圆形播放键、核心主按钮）：`background: var(--em-ink); color: var(--em-bg)` — 深色下纯白黑字、浅色下纯黑灰白字，对比度恒定 > 14:1，且永不与任意色调的专辑封面打架。
  - **单点功能激活色**（`--em-signal`）：`#2d7ff9`（仅用于滑动 Switch 开关开启态与焦点轮廓）。
  - **语义状态点**（6px 圆点）：在线/通过 `#22c55e`、警告/冷却 `#e08a2e`、移除/异常 `#e05260`。

## 排版体系（全页严格 4 档字号，最小 12px）

- `--em-fs-xl: 24px`：当前播放曲名（`font-weight: 700`，`letter-spacing: -0.02em`）
- `--em-fs-lg: 16px`：区块标题、队列/动态主切换标题、OBS 来源名（`font-weight: 600`）
- `--em-fs-md: 13px`：导航链接、队列曲名、输入控件、开关标签、正文（`line-height: 1.5`）
- `--em-fs-sm: 12px`：时间戳、时长、序号、点歌观众、操作注脚、规格参数（全数字启用 `tabular-nums`）

## 空间结构与组件语言

- **三页签精简结构**：顶部导航固定为「控制台」「OBS 展示」「规则设置」，全面依托 EchoMusic 原生歌单系统完成播完续播与自动交接。
- **去卡片化（Open Canvas）**：控制台采用非对称双舞台——左舞台为大尺幅方正封面（`4px` 微圆角 + 轻环境漫射）+ 曲目排版 + 可点击拖动进度条 + 音乐原生播控与接收开关；右舞台为无外框开放式待播队列（带 `42×42` 小封面、支持立即播放/上下移/置顶/移除）/ 实时动态流 / 播放记录 + 极简底线试点歌输入 + 底部唯一微抬升「直播间连接」底座。
- **容器级响应式断点**：`.blive` 作为纯容器查询层（`container: live-console / inline-size`），内嵌 `.blive-inner` 承载边距；支持 `>960px` 宽双栏、`761–960px` 与 `621–760px` 紧凑双栏、以及 `≤620px` / `≤440px` 横向紧凑播放头，保证所有窗口宽度下待播队列首屏可见且零横向溢出。
- **OBS 展示精简聚焦**：仅呈现「歌曲组件（`/song`）」与「纯歌词（`/desktop-lyrics`）」两项核心浏览器来源，配合暗房实时歌词舞台与歌曲组件实时预览，支持自定义字体与一键恢复默认。其中 `/song` 的三区块视觉布局与默认配色直接复刻自开源项目 [Widdit/now-playing-service](https://github.com/Widdit/now-playing-service)（MIT License），代码由本项目独立重写实现。
- **圆角与动效克制**：大封面 `4px`、队列小封面 `3px`、输入框/普通按钮 `6px`、唯一浮层底座 `10px`；仅保留干脆的状态色过渡、开关滑块位移与底部状态 Toast 自动淡出。
