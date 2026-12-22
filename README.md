# EchoMusic直播点歌 (`echomusic-bili-live`)

[![CI](https://github.com/kanade-ovo/echomusic-bili-live/actions/workflows/ci.yml/badge.svg)](https://github.com/kanade-ovo/echomusic-bili-live/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/kanade-ovo/echomusic-bili-live)](https://github.com/kanade-ovo/echomusic-bili-live/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

为 **[EchoMusic](https://github.com/hoowhoami/EchoMusic)**（Windows x64）打造的 **B站直播弹幕点歌插件**。

全程使用 EchoMusic 原生播放器与音质管线播放，无需运行独立的第三方点歌播放器；插件与 Go 弹幕后台组件**100% 全源码开源**，发布包仅 **~3.2 MB**，开箱即用。

---

## 效果预览

![OBS 歌曲组件与透明双语纯歌词实景效果](./docs/images/obs-widgets-showcase.jpg)

| 深色主题控制台（自适应 EchoMusic 深色模式） | 浅色主题控制台（自适应 EchoMusic 浅色模式） |
| :---: | :---: |
| ![深色主题控制台](./docs/images/console-dark.png) | ![浅色主题控制台](./docs/images/console-light.png) |

<details>
<summary>点击展开：防捣乱点歌规则与双模式直播间接入面板</summary>

![规则设置与直播间接入面板](./docs/images/obs-and-rules.png)

</details>

---

## 核心特性

- **双通道 B站直播间接入**：支持「**直播间房间号直连**」（WBI 签名，免身份码）与「**主播身份码（OpenBLive）**」自由切换，断线自动指数退避重连。
- **搜歌点播 + B站视频音轨点播**：
  - 弹幕搜歌接入 EchoMusic 原生曲库。
  - 支持 `BV号`、`av号`、视频链接、`b23.tv` / `bili2233.cn` 短链与多 P（`?p=2` / `p2`），且**支持从夹带聊天文字的弹幕中精准提取视频**。
  - **DASH 独立音轨直连**：优先走 B站 DASH `audio/mp4` 独立音频流（短链展开与后台回退均优先 DASH），**秒级入队播放，无需内置 FFmpeg**；仅在极少数无 DASH 音轨的老视频时自动调用本机系统 `PATH` 中的 `ffmpeg` 转封装。
- **切歌权限与直播间防捣乱**：
  - 4 种切歌策略：`主播 / 管理员 / 当前点歌人`（默认）、`仅主播与管理员`、`投票切歌（满 N 人自动切）`、`所有人可切`。
  - 支持观众发 `取消点歌` / `取消全部点歌` 撤回自己的待播歌曲。
  - 支持管理员名单（UID / OpenID）、观众黑名单、歌曲屏蔽词、自定义指令别名与「**一键复制直播间点歌说明**」。
- **无缝衔接 EchoMusic 原生歌单 & 响度均衡**：
  - 正在播放自建歌单、我喜欢、收藏或云盘歌单时收到点歌，自动等待当前曲目播完无缝切入点歌；点歌播完后自动恢复原歌单与原播放模式（顺序 / 随机 / 单曲循环）。
  - 接入 EchoMusic 原生「音量均衡」（ITU-R BS.1770-5 响度测量），不仅覆盖 BV 点歌与云盘音源，也为**缺少官方响度数据的酷狗曲库新歌**自动实测并对齐目标响度。
  - 深度适配 **EchoMusic 2.3.3** 最小化后台防降频（IPC 驱动弹幕轮询、直读原生歌词存储、BV 来源元数据隔离）。
- **两大 OBS 透明浏览器组件（低开销 60fps 同步）**：
  - **歌曲组件 (`/song`)**：复刻自 [now-playing-service](https://github.com/Widdit/now-playing-service) 经典三区块视觉设计（前端代码独立重写），封面自动取色、超长歌名柔边往返滚动、自动去除外语歌冗余歌手前缀与中文译名（保留 Live / Remix / 版本标注），支持暂停自动隐藏。
  - **纯歌词 (`/desktop-lyrics`)**：完全透明背景，逐帧时钟插值换句（零模糊等待），支持双语翻译、下一句预告、自定义系统字体、字号、颜色与对齐，时间轴按需增量拉取，大幅降低直播 CPU 占用。
- **编辑式极简控制台（Editorial Minimalism）**：自动继承 EchoMusic 深浅双主题，支持多宽度容器级响应式排版、进度条点击跳转、队列插播与上下调序。

---

## 快速安装（1 分钟上手）

> 运行环境：Windows x64 版 **EchoMusic 2.3.2 或更新的 2.x 版本**（推荐 `2.3.3+`）。

1. 前往本仓库 [Releases 页面](https://github.com/kanade-ovo/echomusic-bili-live/releases) 下载最新的 `echomusic-bili-live-vX.Y.Z-win-x64.zip`（约 3.2 MB）。
2. 打开 EchoMusic，进入 **「设置 → 插件管理」**。
3. 将下载的 `.zip` 文件直接拖入插件管理页面，安装后打开 **「B站直播点歌」** 启用开关。
4. 首次启用时 EchoMusic 会弹窗询问是否允许运行弹幕后台组件（`echo-live-helper.exe`），请选择 **「允许并记住」**。
5. 点击左侧导航栏 **「直播点歌」** 进入控制台。

---

## 连接直播间

在控制台底部（或「规则设置」右侧）的 **「直播间连接」** 面板中选择连接方式：

| 方式 | 适用场景 | 配置步骤 |
| :--- | :--- | :--- |
| **房间号直连** | 快速体验、无身份码 | 切换至「房间号直连」→ 填写 B站直播间房间号（如 `21452505`）→「保存连接」→「连接直播间」 |
| **主播身份码** | 长期稳定开播（推荐） | 切换至「主播身份码」→ 填写身份码（接入服务地址与应用 ID 可保持默认或填写自建服务）→「保存连接」→「连接直播间」 |

> [!NOTE]
> B站官方对未登录的匿名房间号直连可能限制弹幕下发。如果连接成功后长时间「接收弹幕」始终为 0，请切换为 **主播身份码** 模式。

---

## OBS 浏览器来源配置

在 OBS Studio 中添加 **「浏览器」** 来源，填入下表地址即可自动同步：

| 组件 | 浏览器来源地址 | 推荐尺寸 | 说明 |
| :--- | :--- | :--- | :--- |
| **歌曲组件** | `http://127.0.0.1:29638/song` | `960 × 160` | 封面、歌名/歌手与进度条，默认封面自动配色 |
| **纯歌词** | `http://127.0.0.1:29638/desktop-lyrics` | `960 × 200` | 完全透明背景，当前歌词 + 翻译 + 下一句（兼容旧地址 `/lyrics`） |

- 所有样式（字体、字号、颜色、对齐、翻译、封面配色等）均可在插件 **「OBS 展示」** 页签实时预览并保存，保存后 OBS 自动更新。
- 插件升级后如 OBS 仍显示旧版页面，请在 OBS 浏览器源属性中点击一次 **「刷新当前页面的缓存」**。

---

## 直播间弹幕指令速查

| 指令格式 | 示例 | 说明 |
| :--- | :--- | :--- |
| `点歌 歌名 [歌手]` | `点歌 七里香 周杰伦` | 通过 EchoMusic 曲库搜歌入队（指令与别名可在规则页自定义） |
| `点歌 BV号/av号/链接` | `点歌 听听 BV1GJ411x7h7 p2` | 解析 B站视频音频入队，支持带文字弹幕、分 P 与 `b23.tv` 短链 |
| `取消点歌` | `取消点歌` / `撤回点歌` | 撤回自己待播队列中最近点播的一首歌 |
| `取消全部点歌` | `取消全部点歌` | 撤回自己待播队列中的全部点歌 |
| `切歌` / `下一首` / `跳过` | `切歌` | 按设置的「切歌权限」跳过当前歌曲或参与投票切歌 |

> 默认开箱规则：每人上限 `5` 首、冷却 `0` 秒、单曲最长 `900` 秒（15 分钟）、切歌默认「主播 / 管理员 / 当前点歌人」。可在「规则设置」页面一键点击 **「复制点歌说明」** 贴入直播间公告。

---

## 项目架构与源码构建

```text
echomusic-bili-live/
├── src/                  # 模块化 ESM 插件源码（控制器、BV DASH 解析、响度、OBS 客户端、Vue UI）
├── helper/               # Go 弹幕与本地媒体代理源码（OpenBLive / 房间号 WBI 直连 / DASH / SSRF 防护）
├── assets/               # manifest.json、默认脱敏 connection.default.json、icon.svg
├── scripts/build.mjs     # 零依赖 Node 构建、Go 编译、ZIP 打包与防泄漏校验脚本
├── test/                 # Node 原生单元测试与产物运行时测试
└── .github/workflows/    # CI 自动测试与 Tag 自动编译发版
```

### 环境要求

- **Node.js** `>= 20`（零第三方 npm 依赖）
- **Go** `>= 1.23`（仅编译 `echo-live-helper.exe` 时需要）

### 常用命令

```bash
# 仅构建前端插件入口（dist/plugin/index.js）
npm run build

# 运行全部 Node.js 单元测试与运行时测试
npm test

# 运行 Go 后台组件 vet 与单元测试
cd helper && go vet ./... && go test -v ./...

# 完整构建：编译 Windows Go helper + 打包发布 ZIP + 安全校验
npm run build:all
# 产物位于 release/echomusic-bili-live-v1.6.0-win-x64.zip 与对应的 .sha256.txt
```

---

## 常见问题排查

- **后台组件提示未启动**：在 EchoMusic 首次弹窗提示中点击 **「允许并记住」**，再点击面板上的 **「启动组件」**。
- **端口冲突**：插件默认使用本机回环端口 `29637`（后台组件）与 `29638`（OBS 服务），请勿同时运行两份插件或占用这两个端口。
- **极少数 B站老视频提示需要 FFmpeg**：绝大多数 B站视频通过 DASH 独立音轨直接播放，无需 FFmpeg；若遇到确实无 DASH 音轨的早期视频，可自行安装 [FFmpeg](https://ffmpeg.org/) 并加入系统 `PATH`（或将 `ffmpeg.exe` 放入插件 `bin/` 目录）即可自动启用转封装。
- **切歌没有反应**：默认仅主播、管理员或当前点歌人可切歌，如需开放全员或投票切歌请在 **「规则设置 → 切歌权限」** 中调整。

---

## 致谢（Acknowledgements）

- **[Widdit/now-playing-service](https://github.com/Widdit/now-playing-service)**（MIT License）：本插件 OBS 歌曲组件（`/song`）的视觉设计源自该开源项目，特此向原作者 Widdit 致谢！
- **EchoMusic**：提供强大的本地音乐播放、音质管线、音量均衡与插件生态支持。

---

## 安全、第三方声明与开源协议

- **安全机制**：每次安装首次启动自动生成 256-bit 随机本地控制令牌（`control-token`）；后台组件仅监听 `127.0.0.1` 回环地址，所有接口强制恒定时间 Token 校验，媒体代理严格限制为 HTTPS B站官方媒体域名白名单。
- **第三方接入服务免责声明**：默认配置中的兼容 OpenBLive 接入地址（`https://src-api.biliaudiobot.com:9443`，`appId: 1661006726438`）为社区公开兼容中转服务，与本项目作者无隶属或运营关系，用户可随时替换为自己的接入服务或使用房间号直连模式。详见 [NOTICE.md](./NOTICE.md)。
- **开源协议**：本项目全部原创代码采用 **[MIT License](./LICENSE)** 开源。
