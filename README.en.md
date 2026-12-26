<p align="center"><img src="packages/workbench/public/logo.svg" alt="CGER" width="80"></p>

<h1 align="center">CGER Canvas</h1>

<p align="center"><strong>Turn a script into a shot list. Keep each shot’s still, camera direction and alternate takes together.</strong></p>
<p align="center"><a href="README.md">简体中文</a> · English · <a href="https://github.com/cgerjimmy-design/cger-canvas/releases/latest">Latest release</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="https://github.com/cgerjimmy-design/cger-canvas/issues">Report an issue</a></p>

CGER Canvas is an open-source storyboarding and editing workspace for short dramas, ads and short films. Plan a scene, generate individual shots, compare takes and send your selections to the timeline in order. You can also import existing footage and audio directly into the editor.

**Want a different performance in shot two?** Choose **另建版本** (New version) on the video. The original clip stays in place and the new node inherits its inputs. Change the direction, generate a take and play both versions in sync. Switch between their soundtracks before choosing one for the cut.

## Try a scene called The Red Scarf

[Windows installer](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-Windows-Setup.exe) · [Universal macOS app](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas-macOS-universal.dmg) · [Single HTML file](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-Canvas.html) · [SHA-256 checksums](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/SHA256SUMS.txt)

Open the downloaded HTML file in a recent version of Chrome or Edge. **You can build this storyboard without an API key or a model call.** Online generation uses your own key and incurs charges from the service you select. The interface is in Chinese. The labels below match the controls on screen.

1. Select **新建画布** (New canvas). In the bottom toolbar, open **分镜表 → 批量分镜** (Shot list → Batch storyboard).
2. Paste all three lines into **分镜内容**. Each line gives the still image, movement and duration in seconds. You can also paste three columns from a spreadsheet.

```text
At a winter train stop, a daughter sits by the window. Her father stands outside. | Hold inside the train as she waves and he points to his neck. | 5
Her father holds a red scarf on the platform. | Push in as he wraps it around his neck and raises an eyebrow at her. | 5
A flash of red peeks out from her coat. | Pull back as she shows him her matching scarf and smiles through the glass. | 5
```

3. Look for **3 镜 · 15 秒** (3 shots, 15 seconds). Pick an aspect ratio and click **创建 3 组分镜**. Each shot gets a **text → storyboard image → video** chain, nine nodes in all. One undo removes the entire batch.
4. Open **分镜表 → 镜头清单** to see the three planned shots. If her scarf is visible in shot one, try adding “her coat is zipped up to her chin” to the first description. Save the reveal of the matching scarves for shot three.

<details>
<summary>Installation, updates and moving older projects</summary>

- **Windows x64** launches from the CGER 无限画布 desktop shortcut. To migrate old browser data, use **CGER 网页版（原画布数据）** in the Start menu. Export from the original browser profile and import into the desktop app.
- **macOS 15 or later** supports Apple silicon and Intel. Drag the app to Applications and run it from a writable location. The Windows installer is unsigned. The Mac app is locally signed and has not been notarized by Apple. If your system blocks it, try the HTML version.
- **Browser** requires no local server or Node.js. Download updates manually and keep the original file path. Changing browser, profile or path can affect access to local data. Use the desktop app for desktop subscriptions and initial cross-origin setup.
- **Desktop updates** since v1.4.4 check GitHub releases at launch and the [public version file](https://cgerjimmy-design.github.io/cger-canvas/version.txt) every minute in the foreground and when you switch back. The check sends no account details, keys or canvas content. Click the version number to see progress or **检查更新** to retry. Once **安装包已校验** appears, quit normally. Wait for backup and installation to finish before reopening. Update v1.4.3 or earlier manually once. Export important canvases before upgrading.
- [Early canvas library interface (v1.1.0)](docs/preview.png)

</details>

## From shot list to edit

| Production task | How to do it |
| --- | --- |
| Track costume changes across episodes | In **分镜表 → 短剧制作** (Drama production), record appearances, looks, character views and voice references. Add camera angles to each location. Choose the look and angle per shot and review continuity warnings. |
| Try several camera moves on one product | Pick a shared product image in the batch storyboard and write a different move on each row. Images feed the storyboard stills. Audio and video feed the video nodes. In a video prompt, `@图片 1` points to that shot’s own storyboard still. |
| Continue an action across a cut | In the editor, use **截当前帧接下一镜** (Current frame) or **尾帧接下一镜** (Last frame). Review the linked reference and starting pose before generating the next shot. |
| Replace a few seconds inside a take | Open **剪辑 → 片段局部重拍** (Edit → Retake a range), set the range and create a retake node from its first and last frames. Check model support and cost before generating. Select the result in the original clip and click **替换选段**. You can undo the edit. |

### Check the request before generating

1. Enter your own CGER key under **API Key**. Check the balance or quota. To use a different endpoint, duplicate the configuration and supply its endpoint, model and key. [Models and pricing](https://cger.duckdns.org/#models)
2. If you need to upload local references, connect your own bucket in **配置 → 对象存储** (Settings → Object storage). The model service may receive signed asset URLs. Prefer a private bucket and short-lived links.
3. Generate and review the still first. In the video node, open **提交预览** (Submission preview). **锁定正文** keeps your wording and line breaks, sends all connected media and leaves out upstream text. Choose **合并文本** to include upstream text. **仅点名** sends only the references you mention and renumbers them in connection order. **上次素材** uses the last saved media order and ignores current connections.
4. Type `@` to pick media. Verify numbering within each media type, order, duration, aspect ratio and model limits. Supported routes include the reference video in the cost estimate. Submit only after review. Relay checks cover the outgoing request and cannot verify how the provider processes it.

**If you lose the connection, check the existing job first.** Reopen the original canvas on the same device with the same key. As of v1.4.9, CGER video jobs with saved identifiers can resume polling after sleep, network loss or a broken download. The result returns to the original node. Recovery reuses the job. A new generation can incur another charge.

<details>
<summary>Recover a job or locate saved files</summary>

- Nodes show the original submission time in your local time zone when available. Keep the canvas open for automatic checks, or select **立即查询** (Check now). Follow the node’s instructions if you paused the job, changed endpoints, ran out of space or lost access to the key.
- For an interrupted download, use **继续下载** (Continue download) or **查询原任务** (Check original job). The app records a submission ID before sending new jobs so a missing receipt can be looked up. If the result remains unavailable, contact the operator privately with the job ID.
- For older nodes with a missing task ID, choose **找回原单**. The list covers jobs submitted or completed in the last 48 hours with the same key and model. Verify the full ID, settings and Beijing time, especially with a shared key, before selecting **取回视频**. Similar jobs are never paired automatically.
- Use **本机保存** (Local files) to choose a dedicated folder per canvas. On Windows, prefer a non-system drive. The app sorts text, images, video and audio into folders. Changing folders also copies existing results and leaves originals in place. **检查并补存** checks for missing files and retries downloads. Expired cloud files may be unrecoverable.
- Without a folder, originals stay in local app storage. Browser folder access requires support and permission. Projects and settings live on the current device. Back up before clearing browser data.

</details>

### Select takes, edit and hand off

Open **分镜表 → 素材对比** to compare images side by side or with a slider, zoom in sync or play two videos together. In **镜头清单**, select and reorder clips. Click **按顺序追加到剪辑** to append them to the existing timeline. Split, reorder and trim clips, then adjust audio start times and levels independently.

| What you need | What to save |
| --- | --- |
| Original files | Choose **本机保存** and verify the files. This folder omits canvas connections and edit history. |
| Nodes and connections | Export a separate canvas backup. A normal export omits the local profile library and editing timeline. |
| Editable clips and tracks | Choose **送到剪映 ↗** to create a new Jianying draft with its own media copies. |
| A playable cut | Choose **合成视频到画布** to save an MP4. This requires local H.264 and AAC encoding support. |

<details>
<summary>Script import, reference profiles and dialogue editing</summary>

- Import DOCX, TXT, Markdown, TSV or Fountain in **短剧制作**. Check the line breakdown and confirm explicitly described relationships before adding them to shots in the same scene. Preview timed boards or clips and reuse node groups as templates.
- Select an image and use **绑定主体** (Subject) or **绑定场景** (Location) to add views to this canvas’s profiles. Use **绑定音色** on audio. **引用档案** links selected references and adds prompt text without starting generation. Video nodes can also use a voice reference.
- Use a solo dialogue recording you have permission to use. Select **分离人声** on a video node or **分离选段人声** in the timeline. Local separation may leave background noise and cannot isolate overlapping speakers. Select **截帧续拍时带上这段人声** to carry the voice into the next shot.
- In **音频修剪** (Trim audio), set the range with the playhead, listen and choose **保存选段**. **从播放头剪开** creates two new nodes. You can undo changes and keep the source.

</details>

<details>
<summary>Jianying draft location and compatibility</summary>

For the first transfer, locate `com.lveditor.draft` in Jianying settings and select it. On Windows and in the browser, also paste the full path. Use a recent Chrome or Edge for browser access. Choose **重选剪映目录** to change folders.

The Mac app tries to launch Jianying. On Windows or in the browser, open the draft from Jianying’s home screen. Save other work and restart Jianying if the list is stale. A draft with two clips and a separate audio track was opened in Jianying Pro 11.8 on Mac. Windows testing covered writes to a simulated folder only. Other versions need verification. Use MP4 if the draft will not open.

</details>

## Desktop assistants and shared media

Use **Agent → 聊天 → 官方订阅** to choose a desktop client and refresh its subscription. **Agent → MCP** lets trusted clients work with the open canvas. Start by listing shots in read-only mode, then preview proposed edits. Granting edit access and approving paid generation are separate steps.

<details>
<summary>Connect Codex, Claude Desktop, Antigravity, MiniMax Code, Doubao or DeepSeek</summary>

Connectors are optional. Desktop packages include Node.js and the MiniMax Code runtime. Choose a client in the canvas’s **MCP** panel. On Windows, the Codex setup can detect missing components and ask before installing them. If you prefer a standalone script, use Node.js 22 or later and download just the one you need.

| Client | Windows | macOS | Finish setup |
| --- | --- | --- | --- |
| Codex | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-codex.command) | Restart the client |
| Claude Desktop | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-claude.command) | Restart the client |
| Antigravity | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-antigravity.command) | Restart the client |
| MiniMax Code | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-minimax.command) | Restart the client |
| Doubao Desktop | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-doubao.command) | Add a custom STDIO connector under Local Computer |
| DeepSeek Harness | [.cmd](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.cmd) | [.command](https://github.com/cgerjimmy-design/cger-canvas/releases/latest/download/CGER-deepseek.command) | Add an MCP server under Plugins → Connectors |

On Windows, run the corresponding `.cmd`. On macOS, type `sh` followed by a space in Terminal, drag in the `.command` file and press Return. The first four installers back up existing configuration and stop on a naming conflict. For Doubao and DeepSeek, confirm the command and arguments in the official client.

Sign in to Codex with ChatGPT. Antigravity needs the official `agy` tool, and MiniMax Code needs a Token Plan login. In Doubao Desktop, connect `cger_canvas` and use the dedicated local-computer chat. Claude and DeepSeek support desktop handoff. The Agent panel lets you review past conversations in a project and choose passages to reuse.

Keep the canvas open. In the browser, click **连接 MCP 文件夹** and choose `CGER-Canvas-MCP` in your home directory. Use `inbox` for large inputs and `outbox` for exports. Chunked transfers still depend on disk and browser quotas. Preview up to 30 shots or 200 operations at once. Generation batches run sequentially. If a receipt takes longer than 40 seconds, check the original command ID before attempting anything else.

</details>

<details>
<summary>Object storage and key management</summary>

For Tencent Cloud COS or Alibaba Cloud OSS, test upload and readback, then use **一键配置跨域** to check cross-origin access. Existing rules are reused. Creating a rule requires permission to read and write bucket CORS settings. Private buckets remain private. [COS setup tutorial in Chinese](https://www.bilibili.com/video/BV1BTyMz1E3N/)

Teams can issue, limit and revoke individual keys in the CGER dashboard. Keep admin credentials and configuration backups containing keys private. For connection help, select **联系作者** in the top bar. Never send your key.

</details>

## Large canvases and shot management

Version 1.5.0 improves continuous dragging, groups, the minimap and batch editing. Go to **分镜表 → 制作工作单** to filter shots by episode, lock shots, inspect references and review proposed AI edits before applying them. Undo a batch in one step. If a job is pending, check its original receipt before starting another generation.

Use **预算与成本** to check local limits, import statements and track costs per accepted shot. Batch reconciliation, price locks and cross-device reservations require a compatible CGER relay. A preview does not hold funds. Confirming a reservation reduces the available balance. Generation requires separate confirmation. On another device, use the same authorized key and check the batch and settings.

## Development and contributions

**Source and releases**

Version 1.5.0 supports single-image generation and reference-image editing for `g7-gpt-image-2.6`. The protocol tests include 3840 × 2160 request examples.

Start with the [shot parser and graph builder](packages/workbench/src/components/canvas/shots/graph.ts) to see how one line becomes three connected nodes.

| Question | Code and tests |
| --- | --- |
| Which prompt, references and settings go out? | [Submission preview](packages/workbench/src/components/canvas/video-review.tsx) · [CGER request builder](packages/model-runtime/src/call-scripts/cger.ts) · [Protocol tests](packages/workbench/tests/call-scripts.test.ts) |
| How does an interrupted download resume? | [Canvas recovery](packages/workbench/src/pages/canvas/hooks/video-recovery.tsx) · [Tests for resuming a job without resubmitting it](packages/server/src/models/tasks-runtime.test.ts) |
| How can another tool work with a project? | [Jianying draft writer](packages/workbench/src/components/canvas/edit/jianying.ts) · [MCP entry point](packages/server/src/personal/stdio.ts) |

**Reporting a problem**

Include the version, operating system, desktop or browser, minimal steps, expected result and actual result in [Issues](https://github.com/cgerjimmy-design/cger-canvas/issues). For a parsing bug, one anonymized row and the expected duration may be enough. Keep keys, order IDs, signed links and client footage out of public reports.

**Contributing a fix**

Describe the affected workflow, what changed and how you verified it. For model request changes, include a sample request and response with dummy credentials. `pnpm test` checks the protocol using fixtures without paid model calls.

<details>
<summary>Build from source and run the protocol tests</summary>

Use Node.js 24+, pnpm 12.6.0 and a POSIX shell at the repository root on macOS or Linux. Cross-building the Windows installer requires NSIS 3. The Mac app requires macOS and Xcode Command Line Tools.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm test
# Windows installer with NSIS 3
node scripts/cger/prepare-runtime.mjs win
pnpm build:windows
# macOS only
node scripts/cger/prepare-runtime.mjs mac
pnpm build:mac
```

Find builds in `dist/release/` and the packaging scripts in [scripts/cger](scripts/cger). The first build uses curl to fetch a pinned [MRX dialogue separation model](https://huggingface.co/audiojs/mrx). The build checks SHA-256 and bundles the model for offline editing without a separate model install or audio upload. The public repository includes the personal canvas and its build workspace. It excludes private projects, keys, preset buckets and team deployment settings.

</details>

## Credits and licenses

CGER Canvas builds on [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas). The upstream authors retain their copyright. See the [changelog](CHANGELOG.md) for CGER’s storyboarding, editing, model integration and job recovery work.

[MIT license](LICENSE) · [Icons](packages/workbench/public/icons/LICENSE-lobe-icons.txt) · [Media dependencies](scripts/cger/EDIT-NOTICES.txt) · [MRX](scripts/cger/MRX-LICENSE.txt) · [Jianying draft template](scripts/cger/DRAFT-LICENSE.txt)
