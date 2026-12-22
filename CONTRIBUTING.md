# 贡献指南 (Contributing)

欢迎为 **EchoMusic · B站直播点歌 (`echomusic-bili-live`)** 提交 Issue 和 Pull Request！

## 本地开发流程

1. 克隆仓库并确认已安装 **Node.js >= 20**（以及可选的 **Go >= 1.23**）：
   ```bash
   git clone https://github.com/kanade-ovo/echomusic-bili-live.git
   cd echomusic-bili-live
   ```
2. 修改 `src/`（插件逻辑与 UI）或 `helper/`（Go 弹幕与代理组件）中的源码。
3. 构建并运行完整测试与安全校验：
   ```bash
   npm run build
   npm test
   npm run verify
   cd helper && go vet ./... && go test -v ./...
   ```
4. 如需完整打包本地可导入 EchoMusic 的 ZIP 安装包：
   ```bash
   npm run build:all
   ```

## 提交规范与安全红线

- **切勿提交二进制产物与个人凭据**：不要将 `dist/`、`release/`、`*.exe`、`*.zip`、个人直播间房间号、主播身份码、B站 Cookie 或固定 Token 提交至仓库。
- **保持零运行时 npm 依赖**：插件前端和构建脚本仅使用浏览器/Vue/Node 原生能力，避免引入庞大依赖树。
- **测试先行**：修复 Bug 或新增规则/解析逻辑时，请同步在 `test/` 或 `helper/main_test.go` 中补充回归测试。
- **遵循视觉规范**：修改控制台样式前请参考 [DESIGN.md](./DESIGN.md)，兼顾深浅双主题与窄窗容器断点。
