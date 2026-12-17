<p align="center"><img src="packages/workbench/public/logo.svg" alt="CGER" width="86"></p>

<h1 align="center">CGER 无限画布</h1>
<p align="center">把文字、参考图、分镜和视频连成一张可编辑的画布。</p>

## 下载 v1.4.8

| 平台 | 下载 | 打开方式 |
| --- | --- | --- |
| Windows | [安装程序](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-Windows-Setup.exe) | x64 桌面应用。请打开桌面「CGER 无限画布」，旧版网页入口保留在开始菜单。 |
| macOS 15 及以上 | [通用磁盘映像](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-macOS-universal.dmg) | 支持 Apple 芯片和 Intel。将应用拖入「应用程序」，再从那里启动。 |
| 浏览器 | [单文件 HTML](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas.html) | 用 Chrome 或 Edge 打开。桌面订阅、首次配置跨域请用安装包。 |

[全部安装包与 SHA-256 校验清单](https://github.com/cgerjimmy-design/cger-canvas/releases/latest) · [问题反馈](https://github.com/cgerjimmy-design/cger-canvas/issues)

生成节点下方显示任务提交时间，使用本机时区。原单恢复保留提交时间，缺少时间的旧任务留空。连接参考视频时，支持相应计价的按秒模型会在生成按钮上显示含参考的整单预估价，断开后自动更新。

从 v1.4.4 起，Windows 和 Mac 桌面版启动时检查 GitHub 正式版，前台每分钟读取[公开版本号](https://cgerjimmy-design.github.io/cger-canvas/version.txt)，切回时补查。发现新版后自动下载并校验 SHA-256。点击顶部版本号可查看进度。显示「安装包已校验」后正常退出，画布会在应用目录旁备份旧版并安装，下次打开生效。请等待安装完成再打开。升级不会强制关闭画布或自动重启。请从可写目录启动，Mac 请先从磁盘映像拖出应用。下载失败时点「检查更新」重试。更新检查不发送账号、Key 或画布内容。

v1.4.3 及以前的桌面版需先手动安装一次新版。单文件网页版继续手动下载，保留原路径。升级前建议导出重要画布备份。

## 找回视频与本机保存

- 待核对的视频会保留订单号。保持原画布打开，使用原 Key，每分钟自动查询原单。点击「立即查询」也只会查原单。长时间无结果请将订单号交给管理员核对上游记录，勿重复生成。

- 升级后，请先用原来的 Key 打开原画布。显示「未取得视频任务编号」的旧节点可以点「找回原单」，按北京时间、规格和编号选择「取回视频」。列表仅含该 Key 同模型最近 48 小时提交或结束的订单。相似订单不会自动配对。重新生成会另行收费。
- 新任务在提交前记录本机核对信息。回执丢失可按原提交号查询。云端已完成但下载中断时，点「查询原任务」补存，保留原订单。
- 点击顶部「本机保存」选择每张画布专用的项目文件夹，Windows 建议避开 C 盘。生成文字、图片、视频、音频自动分类保存。修改目录会补存已有结果，原文件保留。「检查并补存」可以重新核对文件并尝试下载未保存的原件。
- 未选目录时，原件保存在本机应用库。浏览器版写入项目文件夹需要支持目录写入的浏览器和用户授权。请及时核对数量，云端超期或已无法取得的原片无法保证恢复。项目文件夹中的原件不含画布连线和编辑历史，完整迁移请另行导出画布备份。

CGER 视频长任务会跟进原订单，暂时断网、网络超时、切回画布后可恢复查询。结果已生成但下载出错时，先用「查询原任务」，避免重复提交。用户主动暂停、订单需复核、密钥失效或线路改变时请按提示处理。

Windows 安装包没有发行者签名。Mac 应用采用本地签名，未经 Apple 公证，系统可能阻止打开。遇到拦截可以直接使用 HTML 版。画布本身无需 Node.js，无需启动本地服务器。在线查询与生成需要联网，费用按所选线路计收。

![CGER 画布库](docs/preview.png)

旧版浏览器数据不会自动合并。Windows 可通过开始菜单「CGER 网页版（原画布数据）」找回旧入口，请使用原浏览器和原用户资料导出项目，再导入桌面版。

## 直接在画布节点操作

- 每张画布单独保存主体、场景和音色。选中图片，点「绑定主体」或「绑定场景」，新建档案或为已有档案补充三视图、造型和机位。
- 选中有对白的视频，点「分离人声」。本机处理后会在旁边创建音频节点。多人同时说话时不能拆出指定说话人，建议使用有权使用的单人对白。
- 选中音频，点「音频修剪」。拖动播放头，设起点、终点，试听后点「保存选段」。点「从播放头剪开」会把整段原声分成两个新节点。保留原件，可撤销。
- 在音频节点点「绑定音色」选择主体。在图片或视频节点点「引用档案」勾选参考，确认后自动连线并追加提示词。视频可勾选音色，并切换到参考模式。不会自动生成。
- 绑定只作用于本机当前画布，与「分镜表 → 短剧制作」共享档案。导出普通画布不会打包本机档案库。

## 桌面订阅与分享

- 进入「Agent → 聊天 → 官方订阅」，选择客户端、刷新订阅。Codex 用 ChatGPT 登录，反重力需要官方 agy，MiniMax Code 需登录 Token Plan。豆包需要在官方电脑版连接 cger_canvas 并在本地电脑专用对话接单。Claude 与 DeepSeek 提供桌面转交。
- 「Agent → MCP」负责让客户端操作画布。Windows 连接 Codex 有检测、确认安装缺失组件和回执。
- 「配置 → 对象存储」填自己的腾讯云 COS 或阿里云 OSS，测试上传和回读后亮绿灯。点「一键配置跨域」检查分享权限，已有规则不会重复添加。新建规则需要当前桶的跨域读写权限，私有桶仍保持私有。

## 短剧与剪辑

- 「分镜表 → 短剧制作」支持多造型、三视图、服装妆造、专属音色、出场集数和场景多机位。可导入 DOCX、TXT、MD、TSV 或 Fountain 文本，按行拆解。关系提取基于显式句式，勾选确认后才带入同场镜头。
- 逐镜选造型与机位，按时长预演整组分镜或视频，生成相连的文字、图片和视频节点，支持连戏检查、尾帧接镜、剪辑和节点组合模板。
- 「剪辑 → 片段局部重拍」选定起止时间，提取首尾帧并建重拍节点。请确认模型支持首尾帧，核对时长和费用后再点生成。出片后在原片段选择候选替换，可撤销。
- Agent 可按项目整理跨对话进度、查阅原话并选择要引用的内容。新增并行会话、语音入口、图片标注、项目文件夹和更新提示。

## 第一个镜头

[到 CGER 查看模型与价格](https://cger.duckdns.org/#models)。需要选模型或接入帮助时，点画布顶部「联系作者」，用微信扫码。请勿发送密钥。

1. 点「API Key」，在 CGER 线路填入自己的 Key，核对可用余额或令牌额度。公司可在 CGER 后台分发和停用子 Key，按人设置额度。请勿把主账户管理凭据发给客户。
2. 新建画布，点击「分镜」，获得相连的文字、分镜图和视频节点。先写镜头描述，依次生成图片和视频。需要更换线路时，复制线路后单独填写接口、模型和 Key。
3. 使用本地参考素材时，在「对象存储」里配置自己的桶、访问权限和跨域规则。生成请求可能把签名素材链接交给所选模型，建议使用私有桶和有限期链接。[腾讯云 COS 配置视频教程（2 分 49 秒）](https://www.bilibili.com/video/BV1BTyMz1E3N/)
4. 项目与配置保存在当前设备。浏览器配置、打开文件的位置和应用版本可能影响本地数据访问。迁移或清理浏览器数据前请导出画布。请勿分享带有密钥的配置备份。

## 分镜表

1. 在画布底部点「分镜表 → 批量分镜」。一行一个镜头，也可以从表格复制画面、运镜、秒数三列。例如 `雨夜站台，女孩收伞 | 镜头推近，她回头看向车灯 | 6`。
2. 选好画幅和共用参考。角色图、场景图连到各自的分镜图，音频和视频连到视频节点。视频提示词中的 `@图片 1` 指本镜分镜图。核对预览后创建整组节点，可以一次撤销。创建和另建版本都不会自动请求生成。生成时请核对所选模型支持的时长、画幅与参考类型。
3. 想试第二版时，在图片或视频工具栏点「另建版本」，新节点沿用提示词和输入连线。选中两份同类素材点「对比」，或从「分镜表 → 素材对比」进入。图片可滑动、并排和同步放大，视频可同步播放并切换原声。
4. 从「镜头清单」搜索镜头，按想要的顺序选片。底部可前移或后移，再点「按顺序追加到剪辑」。已有时间线保留。

## 剪辑、接下一镜与送到剪映

1. 点击底栏「剪辑」，从画布加入视频和音频，也能直接导入本地文件。拖动播放位置，设入点、出点或分割。视频片段可拖动排序，音频可单独设置起点和音量。时间线自动保存在本机，画布文件的导出不包含剪辑记录。
2. 要保持角色声音，选取有权使用的单人对白，点「分离选段人声」。试听后存为音频节点，或勾选「截帧续拍时带上这段人声」。对白分离在本机进行，可能残留环境音，不区分同时说话的多人。
3. 点「截当前帧接下一镜」或「尾帧接下一镜」。画布创建并连接参考图和下一镜视频节点，可修改提示词后再生成。也可以手动连线，输入 `@` 选择素材。例如「以 @图片 1 为人物参考，沿用 @视频 1 的动作和 @音频 1 的音色」。编号按各类型的连线顺序计算。请选择支持相应参考类型的模型和模式，生成时才提交素材。
4. 点「送到剪映 ↗」，首次使用时选择剪映设置中的本地草稿目录 `com.lveditor.draft`。Windows 和浏览器版使用新版 Chrome 或 Edge，另需粘贴该文件夹的完整路径。画布会记住位置，浏览器也可能再次询问读写权限。更改保存位置时勾选「重选剪映目录」。
5. 每次发送都创建独立的 CGER 草稿和素材副本。Mac 应用会尝试唤起剪映，Windows 和浏览器用户请从剪映首页打开。列表未更新时，请先保存其他工作并重启剪映。已在 Mac 剪映专业版 11.8 实际打开带两段视频和单独音轨的样例。Windows 仅通过模拟目录写入测试。草稿格式随剪映版本变化，其他版本仍需实测。可另点「合成视频到画布」保存 MP4，再导入剪映。合成使用本机 H.264 和 AAC 编码器，建议使用新版 Chrome。

## 可选的官方桌面客户端连接器

正常使用画布无需安装下列文件。桌面安装包内置 Node.js 和 MiniMax Code 运行组件。单独使用下载的连接器时，准备 Node.js 22 或更高版本，只下载自己使用的客户端对应的一项。也可在画布中点「MCP」选择客户端。两种方式任选一种。

| 官方客户端 | Windows | macOS | 完成连接 |
| --- | --- | --- | --- |
| Codex | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.command) | 安装后重启客户端 |
| Claude Desktop | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.command) | 安装后重启客户端 |
| Antigravity（反重力） | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.command) | 安装后重启客户端 |
| MiniMax Code | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.command) | 安装后重启客户端 |
| 豆包桌面版 | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.command) | 在「本地电脑」添加自定义 STDIO 连接器 |
| DeepSeek Harness | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.command) | 在「插件」的「连接器」中添加 MCP 服务器 |

Windows 运行对应的 `.cmd`。macOS 可在终端输入 `sh` 和空格，再拖入下载的 `.command` 文件并回车。前四种安装器会备份已有配置，遇到同名冲突会停止。豆包和 DeepSeek 的安装器准备命令与参数，请在官方客户端逐项确认。

打开画布并保持运行。浏览器版还需点「连接 MCP 文件夹」，选择个人目录下的 `CGER-Canvas-MCP`。只向可信客户端开放画布。可先用只读模式列出项目，再授权编辑。提交付费生成前还需要在画布内确认。

大文件可以放进专用目录的 `inbox`，导出结果在 `outbox`。文件按块传输，容量受磁盘与浏览器配额影响。每次可预演 30 镜或 200 项操作，生成批次串行执行。等待回执超过 40 秒后，请按原命令号查单，避免重复提交。

## 从源码构建

在 macOS 或 Linux 的项目根目录使用 Node.js 24+、pnpm 12.6.0 和 POSIX shell。Windows 安装包可通过 NSIS 3 在这些构建机上交叉生成。Mac 应用需要 macOS 和 Xcode 命令行工具。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm test
# 需要 NSIS 3
node scripts/cger/prepare-runtime.mjs win
pnpm build:windows
# 仅 macOS
node scripts/cger/prepare-runtime.mjs mac
pnpm build:mac
```

首次构建需要 curl 联网下载固定版本的 [MRX 对白分离模型](https://huggingface.co/audiojs/mrx)，构建脚本检查 SHA-256 并嵌入安装包。离线剪辑无需另装模型、部署服务或上传声音。许可见 [媒体依赖](scripts/cger/EDIT-NOTICES.txt)、[MRX](scripts/cger/MRX-LICENSE.txt) 和 [剪映草稿模板](scripts/cger/DRAFT-LICENSE.txt)。

产物位于 `dist/release/`。工作台在 `packages/workbench`，CGER 调用协议在 `packages/model-runtime/src/call-scripts/cger.ts`，MCP 入口在 `packages/server/src/personal`，打包脚本在 `scripts/cger`。公开源码仅含个人画布和构建所需的工作区，未附带私人项目、密钥、预设存储桶或团队部署配置。

## 开源许可

基于 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas) 开发，原项目版权归原作者所有。保留 [MIT 许可证](LICENSE) 和 [图标许可](packages/workbench/public/icons/LICENSE-lobe-icons.txt)。CGER 版本改动见 [更新记录](CHANGELOG.md)。
