<p align="center"><img src="packages/workbench/public/logo.svg" alt="CGER" width="80"></p>

<h1 align="center">CGER 无限画布</h1>

<p align="center"><strong>把剧本拆成镜头，让每个镜头连着自己的画面、运镜和备选片段。</strong></p>
<p align="center">简体中文 · <a href="README.en.md">English</a> · <a href="https://github.com/cgerjimmy-design/cger-canvas/releases/latest">下载最新版</a> · <a href="CHANGELOG.md">更新记录</a> · <a href="https://github.com/cgerjimmy-design/cger-canvas/issues">反馈问题</a></p>

CGER 无限画布是一款开源的分镜与剪辑工作台，适合制作短剧、广告和故事短片。你可以先排好整场戏，再逐镜生成、比较版本，把选中的片段按顺序送进时间线。已有视频和音频也能直接导入剪辑。

**只想改第二镜的表演？** 在第二镜的视频节点上点「另建版本」，保留原片和输入连线。改完运镜、生成新片后，两版可以同步播放、切换原声。选好再剪，其他镜头不用重做。

## 试做三镜短片《红围巾》

[Windows 安装包](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-Windows-Setup.exe) · [macOS 通用版](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-macOS-universal.dmg) · [单文件网页版](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas.html) · [SHA-256 校验清单](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/SHA256SUMS.txt)

用新版 Chrome 或 Edge 打开下载的 HTML 文件就能试。**搭分镜无需 API Key，也不会调用模型。** 在线生成需要自己的密钥，按所选服务计费。

1. 点「新建画布」，在底栏打开「分镜表 → 批量分镜」。
2. 把下面三行一起粘贴进「分镜内容」。每行依次是画面、运镜与动作、秒数，也可以从表格直接复制三列。

```text
冬日站台，女儿坐在靠窗的座位上，父亲站在车窗外 | 车内固定镜头，女儿隔窗挥手，父亲指了指自己的脖子 | 5
父亲站在窗外，手里拿着一条红围巾 | 镜头推近，父亲把围巾围好，朝车内挑了挑眉 | 5
女儿的外套领口露出一角红色 | 镜头从领口拉到半身，女儿拉出同款红围巾，隔着玻璃朝父亲笑 | 5
```

3. 预览应显示 **3 镜 · 15 秒**。选好画幅，点「创建 3 组分镜」。每镜建立一组 **文字 → 分镜图 → 视频**，共 9 个节点。整批可以一次撤销。
4. 再打开「分镜表 → 镜头清单」，能看到三条待制作的镜头。如果第一镜已经看见女儿的红围巾，就把第一行改成「女儿把外套拉链拉到下巴」，让观众到第三镜才发现父女戴着同款围巾。

<details>
<summary>安装、升级与旧画布迁移</summary>

- **Windows x64** 安装后打开桌面「CGER 无限画布」。旧版浏览器数据不会自动合并。可从开始菜单「CGER 网页版（原画布数据）」进入，用原浏览器和原用户资料导出，再导入桌面版。
- **macOS 15 及以上** 支持 Apple 芯片和 Intel。将应用拖入「应用程序」，从可写目录启动。Windows 安装包没有发行者签名，Mac 采用本地签名，未经 Apple 公证。系统拦截时可用 HTML 版。
- **网页版** 无需 Node.js 或本地服务器。更新时手动下载并保留原路径，浏览器、用户资料或文件位置变化可能影响数据访问。使用桌面订阅和首次配置跨域时建议用安装包。
- **桌面更新** 从 v1.4.4 起，启动时检查 GitHub 正式版，前台每分钟读取[公开版本号](https://cgerjimmy-design.github.io/cger-canvas/version.txt)，切回时补查。检查不发送账号、密钥或画布内容。点击顶部版本号查看下载进度，失败时点「检查更新」。显示「安装包已校验」后正常退出，等待备份和安装完成再打开。v1.4.3 及更早版本先手动更新一次。升级前请导出重要画布。
- [查看早期画布库界面（v1.1.0）](docs/preview.png)

</details>

## 从分镜到成片

| 制作时遇到的问题 | 在画布里怎么做 |
| --- | --- |
| 同一个角色跨集换装，如何选对造型？ | 在「分镜表 → 短剧制作」登记出场集数、造型、三视图和音色，给场景添加不同机位。逐镜指定造型与机位，检查连戏提示。 |
| 多条广告共用一张产品图，如何试不同运镜？ | 批量分镜时选产品图作共用参考，逐行写不同动作。图片连到各镜分镜图，音频和视频连到视频节点。视频里的 `@图片 1` 指本镜分镜图。 |
| 下一镜如何延续上一镜的动作？ | 在剪辑中点「截当前帧接下一镜」或「尾帧接下一镜」，画布会连好参考图和下一镜视频节点。检查动作起点，再决定是否生成。 |
| 一条素材只有中间几秒需要改？ | 在「剪辑 → 片段局部重拍」设起止点，提取首尾帧并建重拍节点。选支持首尾帧的模型，核价后生成。回到原片段选候选，再点「替换选段」。保留原件，可撤销。 |

### 生成前，核对发送内容

1. 在「API Key」填写自己的 CGER 密钥，核对余额或额度。需要其他线路时，复制线路后单独配置接口、模型和密钥。[查看模型与价格](https://cger.duckdns.org/#models)
2. 本地参考素材需要上传时，在「配置 → 对象存储」配置自己的存储桶。在线请求可能将素材的签名链接交给模型服务，建议使用私有桶和限时链接。
3. 先生成并检查分镜图，再打开视频节点的「提交预览」。默认「锁定正文」会发送所有连线素材，保留正文和换行，不追加上游文字。需要带入文字选「合并文本」。选「仅点名」时，只发明确引用的素材和文字，并按连线顺序重新编号。「上次素材」沿用上次保存的顺序，忽略当前连线。
4. 输入 `@` 选择参考，按类型分别核对编号、顺序、时长、画幅和模型限制。支持参考视频计价的线路会显示整单预估价。确认后再点生成。中转核验只覆盖请求发出前的内容，无法保证上游如何处理。

**断线后先查原单。** 使用原设备、原密钥打开原画布。v1.4.9 可在断网、休眠或下载中断后续查已保存的 CGER 视频订单，将结果放回原节点。续查不会重新提交生成，另点生成可能再次计费。

<details>
<summary>原单、下载和本机文件排查</summary>

- 生成节点显示本机时区的提交时间，恢复时保留原时间，旧任务缺少时间则留空。待核对任务会保留订单号，保持原画布打开可自动续查，也可点「立即查询」。主动暂停、密钥失效、线路改变或磁盘空间不足时，按节点提示处理。
- 已完成但没下载完，点「继续下载」或「查询原任务」。新任务提交前会保存本机核对信息，回执丢失时可按原提交号查询。长时间无结果，请把订单号交给管理员核对。
- 旧节点显示「未取得视频任务编号」时，点「找回原单」。列表只含同一密钥、同一模型最近 48 小时提交或结束的订单。按北京时间、规格和完整编号确认后点「取回视频」。共用密钥时尤其要核对，系统不会按相似内容自动配对。
- 在顶部「本机保存」为每张画布选独立项目文件夹，Windows 建议避开系统盘。文字、图片、视频和音频会分类保存。修改目录会补存现有结果，保留原文件。「检查并补存」可核对文件并重试下载，云端过期的原件可能无法找回。
- 未选目录时使用本机应用库。网页版写入文件夹需要浏览器支持并授权。项目和配置保存在当前设备，清理浏览器数据前请先备份。

</details>

### 选片、剪辑与交接

在「分镜表 → 素材对比」并排或滑动查看图片、同步放大细节，或同步播放两条视频。在「镜头清单」按剪辑顺序选片，前后调整后点「按顺序追加到剪辑」，保留已有时间线。可在时间线分割、拖动排序、设入出点，单独调整音轨起点和音量。

| 要带走什么 | 保存方式 |
| --- | --- |
| 生成的原件 | 用「本机保存」并核对文件。原件目录不含画布连线和编辑历史。 |
| 画布节点和连线 | 另行导出画布备份。普通画布导出不含本机档案库和剪辑时间线。 |
| 可继续剪的片段和音轨 | 点「送到剪映 ↗」，每次新建独立草稿并复制素材。 |
| 便于播放的成片 | 点「合成视频到画布」保存 MP4，依赖本机 H.264 和 AAC 编码能力。 |

<details>
<summary>导入剧本、绑定档案与修剪人声</summary>

- 「短剧制作」可导入 DOCX、TXT、Markdown、TSV 或 Fountain 文本。按行拆解后核对人物关系，只有勾选确认的关系才带入同场镜头。可按时长预演整组分镜或视频，复用节点组合模板。
- 选图片点「绑定主体」或「绑定场景」，为本画布建立档案或补充视角。选音频点「绑定音色」。图片或视频节点用「引用档案」连线并追加提示词，视频可选音色、切换参考模式。引用后不会自动生成。
- 选有使用授权的单人对白，在视频节点点「分离人声」，或在时间线点「分离选段人声」。本机处理，可能残留环境声，无法拆开同时说话的多人。续拍时可勾选「截帧续拍时带上这段人声」。
- 在音频节点点「音频修剪」，拖动播放头设起止点，试听后「保存选段」。「从播放头剪开」会创建两个新节点。原件保留，操作可撤销。

</details>

<details>
<summary>剪映草稿的位置和兼容范围</summary>

首次发送时，在剪映设置中找到本地草稿目录 `com.lveditor.draft` 并选中。Windows 和网页版还需填写完整路径，网页版建议用新版 Chrome 或 Edge。更换位置勾选「重选剪映目录」。

Mac 应用会尝试唤起剪映。Windows 和网页版请从剪映首页打开，列表未更新时先保存其他工作再重启剪映。已在 Mac 剪映专业版 11.8 打开双视频片段加独立音轨的样例。Windows 仅验证过模拟目录写入，其他版本仍需实测。无法导入时可改用 MP4。

</details>

## 连接桌面助手与共享素材

用 **Agent → 聊天 → 官方订阅** 选择客户端、刷新订阅。用 **Agent → MCP** 让受信任的客户端操作打开的画布。可以先让助手只读列出镜头，再预演要改的连线。授权编辑与确认付费生成是两个步骤。

<details>
<summary>连接 Codex、Claude Desktop、Antigravity、MiniMax Code、豆包和 DeepSeek</summary>

一般使用画布无需单独安装连接器。桌面安装包内置 Node.js 和 MiniMax Code 运行组件。可在画布中点「MCP」选择客户端，Windows 版连接 Codex 时可检测并在确认后安装缺失组件。若选用下表的独立脚本，先准备 Node.js 22 或更高版本，只下载自己需要的一项。

| 官方客户端 | Windows | macOS | 完成连接 |
| --- | --- | --- | --- |
| Codex | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.command) | 安装后重启客户端 |
| Claude Desktop | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.command) | 安装后重启客户端 |
| Antigravity（反重力） | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.command) | 安装后重启客户端 |
| MiniMax Code | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.command) | 安装后重启客户端 |
| 豆包桌面版 | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.command) | 在「本地电脑」添加自定义 STDIO 连接器 |
| DeepSeek Harness | [下载 .cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.cmd) | [下载 .command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.command) | 在「插件」的「连接器」中添加 MCP 服务器 |

Windows 运行 `.cmd`。macOS 可在终端输入 `sh` 加一个空格，再拖入 `.command` 文件并回车。前四项会备份已有配置，遇同名冲突停止。豆包和 DeepSeek 会给出命令与参数，请在官方客户端确认。

Codex 使用 ChatGPT 登录，Antigravity 需要官方 `agy`，MiniMax Code 需登录 Token Plan。豆包电脑版连接 `cger_canvas` 后在「本地电脑」专用对话接单。Claude 和 DeepSeek 支持桌面转交。Agent 可按项目查阅跨对话记录，选择要引用的原话。

保持画布打开。网页版还需点「连接 MCP 文件夹」，选择个人目录下的 `CGER-Canvas-MCP`。大文件放入 `inbox`，导出结果在 `outbox`。分块传输仍受磁盘和浏览器配额限制。每次可预演 30 镜或 200 项操作，生成批次串行执行。等待回执超过 40 秒，请用原命令号查单，避免重复提交。

</details>

<details>
<summary>对象存储与密钥管理</summary>

腾讯云 COS 或阿里云 OSS 可先测试上传和回读，再点「一键配置跨域」。已有规则不会重复添加，新建规则需要该桶的跨域配置读写权限，私有桶仍保持私有。[腾讯云 COS 配置教程](https://www.bilibili.com/video/BV1BTyMz1E3N/)

团队可在 CGER 后台按人分发、限额和停用子密钥。不要分发管理凭据或含密钥的配置备份。需要接入帮助时点顶部「联系作者」，请勿发送密钥。

</details>

## 大画布与制作工作单

v1.5.0 改进了连续拖动、分组、小地图和 AI 批量编辑。打开「分镜表 → 制作工作单」可按集筛选、锁镜、核对参考素材、逐项审阅 AI 改稿并整批撤销。已有待核任务时先查原单，避免重复生成。

「预算与成本」可以本机预检、导入对账单并统计采用镜头成本。批量核单、锁价和跨设备预留需要配套中转站支持。预检不占用资金。确认预留会占用可用额度，实际生成需要另行确认。跨设备请使用同一授权密钥并核对批次和规格。

## 开发与贡献

**源码与发行版**　v1.5.0 支持 G7 图片模型（`g7-gpt-image-2.6`）的单张生成与参考图编辑适配。可在协议测试中查看 3840 × 2160 的请求样例。

想了解一条分镜如何变成三个节点，可从 [分镜解析与连线](packages/workbench/src/components/canvas/shots/graph.ts) 看起。若要排查生成或恢复问题，可沿下面的路径核对。

| 要核对的问题 | 实现与测试 |
| --- | --- |
| 发送了哪些文字、参考素材和参数？ | [提交预览](packages/workbench/src/components/canvas/video-review.tsx) · [CGER 请求组装](packages/model-runtime/src/call-scripts/cger.ts) · [协议测试](packages/workbench/tests/call-scripts.test.ts) |
| 下载中断后，如何继续原任务？ | [画布恢复逻辑](packages/workbench/src/pages/canvas/hooks/video-recovery.tsx) · [任务恢复与防重复提交测试](packages/server/src/models/tasks-runtime.test.ts) |
| 怎样对接剪映或让外部助手操作画布？ | [剪映草稿](packages/workbench/src/components/canvas/edit/jianying.ts) · [MCP 入口](packages/server/src/personal/stdio.ts) |

**反馈问题** 请在 [Issues](https://github.com/cgerjimmy-design/cger-canvas/issues) 写明版本、系统、桌面或网页入口、最短复现步骤、预期和实际结果。例如分镜解析有误时，附一行脱敏后的输入和预期秒数即可。不要公开密钥、订单号、签名链接或客户原片。

**提交改动** 请说明受影响的操作、改前改后差异和验证方式。变更模型请求时，请附一组无真实凭据的请求与响应样例。`pnpm test` 使用固定样例核对协议，不发起付费生成。

<details>
<summary>从源码构建与运行协议测试</summary>

在 macOS 或 Linux 的项目根目录使用 Node.js 24+、pnpm 12.6.0 和 POSIX shell。Windows 安装包可用 NSIS 3 交叉构建。Mac 应用需要 macOS 和 Xcode 命令行工具。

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

产物位于 `dist/release/`，脚本见 [scripts/cger](scripts/cger)。首次构建需要 curl 联网下载固定版本的 [MRX 对白分离模型](https://huggingface.co/audiojs/mrx)。脚本核对 SHA-256 并打包，离线剪辑无需另装模型或上传声音。公开仓库只含个人画布及构建工作区，不含私人项目、密钥、预设存储桶或团队部署配置。

</details>

## 来源与许可

CGER 无限画布基于 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas) 开发，原项目版权归原作者所有。CGER 版本的分镜、剪辑、模型接入及任务恢复改动见 [更新记录](CHANGELOG.md)。

[MIT 许可证](LICENSE) · [图标许可](packages/workbench/public/icons/LICENSE-lobe-icons.txt) · [媒体依赖](scripts/cger/EDIT-NOTICES.txt) · [MRX](scripts/cger/MRX-LICENSE.txt) · [剪映草稿模板](scripts/cger/DRAFT-LICENSE.txt)
