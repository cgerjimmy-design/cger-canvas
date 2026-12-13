<p align="center"><img src="packages/workbench/public/logo.svg" alt="CGER" width="86"></p>

<h1 align="center">CGER 无限画布</h1>
<p align="center">把文字、参考图、分镜和视频连成一张可编辑的画布。</p>

## 下载 v1.1.1

| 平台 | 下载 | 打开方式 |
| --- | --- | --- |
| Windows | [安装程序](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-Windows-Setup.exe) | 为当前用户创建桌面和开始菜单快捷方式。默认浏览器建议使用新版 Edge 或 Chrome。 |
| macOS 15 及以上 | [通用磁盘映像](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-macOS-universal.dmg) | 支持 Apple 芯片和 Intel。将应用拖入「应用程序」，再从那里启动。 |
| 浏览器 | [单文件 HTML](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas.html) | 保存在固定位置，用新版 Chrome 或 Edge 双击打开。 |

[全部安装包与 SHA-256 校验清单](https://github.com/cgerjimmy-design/cger-canvas/releases/latest) · [问题反馈](https://github.com/cgerjimmy-design/cger-canvas/issues)

Windows 安装包没有发行者签名。Mac 应用采用本地签名，未经 Apple 公证，系统可能阻止打开。遇到拦截可以直接使用 HTML 版。画布本身无需 Node.js，无需启动本地服务器。在线查询与生成需要联网，费用按所选线路计收。

![CGER 画布库](docs/preview.png)

## 第一个镜头

[到 CGER 查看模型与价格](https://cger.duckdns.org/#models)。需要选模型或接入帮助时，点画布顶部「联系作者」，用微信扫码。请勿发送密钥。

1. 点「API Key」，在 CGER 线路填入自己的 Key，核对可用余额或令牌额度。公司可在 CGER 后台分发和停用子 Key，按人设置额度。请勿把主账户管理凭据发给客户。
2. 新建画布，点击「分镜」，获得相连的文字、分镜图和视频节点。先写镜头描述，依次生成图片和视频。需要更换线路时，复制线路后单独填写接口、模型和 Key。
3. 使用本地参考素材时，在「对象存储」里配置自己的桶、访问权限和跨域规则。生成请求可能把签名素材链接交给所选模型，建议使用私有桶和有限期链接。[腾讯云 COS 配置视频教程（2 分 49 秒）](https://www.bilibili.com/video/BV1BTyMz1E3N/)
4. 项目与配置保存在当前设备。浏览器配置、打开文件的位置和应用版本可能影响本地数据访问。迁移或清理浏览器数据前请导出画布。请勿分享带有密钥的配置备份。

## 可选的官方桌面客户端连接器

正常使用画布无需安装下列文件。需要从桌面 AI 操作画布时，准备 Node.js 22 或更高版本，只下载自己所用客户端对应的一项。也可在画布中点「MCP」选择客户端。两种方式任选一种。

| 官方客户端 | Windows | macOS | 完成连接 |
| --- | --- | --- | --- |
| Codex | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.command) | 安装后重启客户端 |
| Claude Desktop | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.command) | 安装后重启客户端 |
| Antigravity（反重力） | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.command) | 安装后重启客户端 |
| 豆包桌面版 | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.command) | 在「本地电脑」添加自定义 STDIO 连接器 |
| DeepSeek Harness | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.command) | 在「插件」的「连接器」中添加 MCP 服务器 |

Windows 运行对应的 `.cmd`。macOS 可在终端输入 `sh` 和空格，再拖入下载的 `.command` 文件并回车。前三种安装器会备份已有配置，遇到同名冲突会停止。豆包和 DeepSeek 的安装器准备命令与参数，请在官方客户端逐项确认。

打开画布并保持运行。浏览器版还需点「连接 MCP 文件夹」，选择个人目录下的 `CGER-Canvas-MCP`。只向可信客户端开放画布。可先用只读模式列出项目，再授权编辑。提交付费生成前还需要在画布内确认。

大文件可以放进专用目录的 `inbox`，导出结果在 `outbox`。文件按块传输，容量受磁盘与浏览器配额影响。每次可预演 30 镜或 200 项操作，生成批次串行执行。等待回执超过 40 秒后，请按原命令号查单，避免重复提交。

## 从源码构建

在 macOS 或 Linux 的项目根目录使用 Node.js 24+、pnpm 12.6.0 和 POSIX shell。Windows 安装包可通过 NSIS 3 在这些构建机上交叉生成。Mac 应用需要 macOS 和 Xcode 命令行工具。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm test
# 需要 NSIS 3
pnpm build:windows
# 仅 macOS
pnpm build:mac
```

产物位于 `dist/release/`。工作台在 `packages/workbench`，CGER 调用协议在 `packages/model-runtime/src/call-scripts/cger.ts`，MCP 入口在 `packages/server/src/personal`，打包脚本在 `scripts/cger`。公开源码仅含个人画布和构建所需的工作区，未附带私人项目、密钥、预设存储桶或团队部署配置。

## 开源许可

基于 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas) 开发，原项目版权归原作者所有。保留 [MIT 许可证](LICENSE) 和 [图标许可](packages/workbench/public/icons/LICENSE-lobe-icons.txt)。CGER 版本改动见 [更新记录](CHANGELOG.md)。
