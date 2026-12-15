import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

import { createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";

initializeStorage(createMemoryStorage());
initializeNetwork({ kind: "browser", url: (u) => u });

const { compareNaturalNames, extractFileBaseName, sortFilesNaturally } = await import("../src/lib/canvas/media-sort-link");
const { normalizeJianyingDraftRoot, makeDraft } = await import("../src/components/canvas/edit/jianying");
const { sanitizeShareText } = await import("../src/lib/canvas/share");
const { isImeComposing, resetImeCompositionState, resolveHistoryShortcut } = await import("../src/lib/keyboard-event");
const { computeWheelZoomFactor, normalizeWheelDelta, shouldSuppressMiddleClickAutoscroll } = await import(
    "../src/components/canvas/infinite-canvas"
);
const { bindMentions, filterResourceMentionCandidates, resolveMentions } = await import("../src/lib/canvas/linked-media");
const { normalizeLooseImageReferenceMentions } = await import("../src/lib/image-reference-prompt");
const { normalizePastedPromptText, serializePromptEditorDom } = await import(
    "../src/components/canvas/canvas-prompt-chip-input"
);

const requireCjs = createRequire(import.meta.url);
const windowsFiles = requireCjs("../../../apps/web/windows/files.cjs") as {
    renameSyncWithRetry: (
        from: string,
        to: string,
        attempts?: number,
        renameFn?: (a: string, b: string) => void,
        sleepFn?: (ms: number) => void,
    ) => void;
};
const desktopUpdates = requireCjs("../../../apps/web/mac/updates.cjs") as {
    renameSyncWithRetry: (
        from: string,
        to: string,
        attempts?: number,
        renameFn?: (a: string, b: string) => void,
        sleepFn?: (ms: number) => void,
    ) => void;
    swap: (
        pairs: Array<[string, string, string]>,
        validate: () => void,
        renameFn?: (a: string, b: string) => void,
    ) => void;
};

test("Windows (path.win32) 反斜杠路径、盘符、UNC 与全角数字文件名提取及自然排序", () => {
    assert.equal(extractFileBaseName(path.win32.join("D:\\短剧项目\\第一集", "02_全景.png")), "02_全景.png");
    assert.equal(extractFileBaseName('"C:\\Users\\导演\\Desktop\\镜头 10.mp4"'), "镜头 10.mp4");
    assert.equal(extractFileBaseName("\\\\StudioNAS\\share\\分镜\\图一.webp\\"), "图一.webp");

    // 即使传入混合不同盘符/目录前缀的 Windows 全路径与全角数字，排序也严格按纯文件名自然序（绝不被 D:\ / Z:\ 目录前缀污染）
    const unsorted = [
        { name: path.win32.join("A:\\素材库\\批次A", "镜头10.png") },
        { name: path.win32.join("Z:\\素材库\\批次B", "镜头2.png") },
        { name: "\\\\StudioNAS\\share\\镜头０３.png" },
        { name: '"C:\\Users\\Admin\\Downloads\\镜头一.png"' },
    ];
    const sorted = sortFilesNaturally(unsorted).map((f) => extractFileBaseName(f.name));
    assert.deepEqual(sorted, ["镜头一.png", "镜头2.png", "镜头０３.png", "镜头10.png"]);
    assert.ok(compareNaturalNames("D:\\a\\图二.png", "C:\\z\\图十.png") < 0);
});

test("剪映 Windows 草稿目录校验与导出：兼容资源管理器带引号路径、大小写盘符、UNC 共享目录与反斜杠", () => {
    // Windows「复制文件地址」默认带首尾双引号与反斜杠
    const winQuoted =
        '"C:\\Users\\导演\\AppData\\Local\\JianyingPro\\User Data\\Projects\\com.lveditor.draft\\"';
    const normalizedDrive = normalizeJianyingDraftRoot(winQuoted);
    assert.equal(
        normalizedDrive,
        "C:/Users/导演/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft",
    );

    // Windows 局域网 NAS UNC 路径与大小写目录名兼容
    const winUnc = "\\\\StudioNAS\\EditShare\\Jianying\\COM.LVEDITOR.DRAFT\\";
    const normalizedUnc = normalizeJianyingDraftRoot(winUnc);
    assert.equal(normalizedUnc, "//StudioNAS/EditShare/Jianying/com.lveditor.draft");

    // 越界与错误目录拒绝
    assert.throws(() => normalizeJianyingDraftRoot("C:\\Users\\..\\com.lveditor.draft"));
    assert.throws(() => normalizeJianyingDraftRoot("D:\\JianyingPro\\Projects"));

    // Windows 草稿生成 draft_content.json 与 platform.os === "windows"
    const draft = makeDraft(
        [
            {
                id: "p1",
                asset: "a1",
                at: 0,
                start: 0,
                length: 3,
                gain: 1,
                media: {
                    id: "a1",
                    kind: "video",
                    title: "镜头01",
                    blob: new Blob([new Uint8Array([0, 1, 2, 3])], { type: "video/mp4" }),
                    duration: 3,
                    width: 1920,
                    height: 1080,
                },
            },
        ],
        normalizedDrive,
        "CGER-TEST",
        /^(?:[a-z]:\/|\/\/)/i.test(normalizedDrive),
    );
    assert.equal(draft.file, "draft_content.json");
    assert.equal(draft.content.platform.os, "windows");
});

test("静态分享脱敏：完整覆盖 Windows C:/D: 盘符、Program Files (x86)/User Data 带空格路径、JSON 双转义反斜杠、UNC 与 CRLF", () => {
    const raw = [
        "分镜说明：夜雨霓虹街头，主角回头特写",
        "本地素材来自 C:\\Users\\Zhang San\\AppData\\Local\\JianyingPro\\User Data\\Projects\\shot01.mp4，请参考构图",
        "工具安装于 C:\\Program Files (x86)\\CGER\\tool.exe 与 D:/Program Files/Studio/preset.json",
        '配置快照 {"path":"C:\\\\Users\\\\Administrator\\\\Desktop\\\\secret-note.txt"}',
        "团队共享盘 \\\\StudioNAS\\PrivateShare\\第01集\\粗剪.mp4",
    ].join("\r\n");

    const sanitized = sanitizeShareText(raw);
    assert.ok(sanitized.includes("夜雨霓虹街头，主角回头特写"));
    assert.ok(!sanitized.includes("C:\\Users"));
    assert.ok(!sanitized.includes("User Data\\Projects"));
    assert.ok(!sanitized.includes("Program Files (x86)"));
    assert.ok(!sanitized.includes("D:/Program Files"));
    assert.ok(!sanitized.includes("Administrator"));
    assert.ok(!sanitized.includes("StudioNAS"));
    assert.ok(!sanitized.includes("\r"), "输出统一归一化为 LF");
});

test("Windows 键鼠交互：Ctrl+Y 标准重做、输入法 229/数字选词/Shift 切中英文防误触、鼠标中键防滚屏圆标与物理滚轮阻尼", () => {
    resetImeCompositionState();

    // 1. Ctrl+Z 撤销、Ctrl+Shift+Z 重做、Windows 标准 Ctrl+Y 重做并存
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "z" }), "undo");
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, shiftKey: true, key: "Z" }), "redo");
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "y" }), "redo");
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "Y", code: "KeyY" }), "redo");
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, shiftKey: true, key: "Y" }), null);
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, altKey: true, key: "y" }), null);

    // 2. Windows 微软拼音 / 搜狗输入法组词期间（keyCode === 229 / Process / isComposing）严禁触发 Ctrl+Y / Ctrl+Z
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "y", keyCode: 229 }), null);
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "Process", code: "KeyZ" }), null);
    assert.equal(resolveHistoryShortcut({ ctrlKey: true, key: "z", isComposing: true }), null);

    // 模拟全局 window compositionstart -> compositionend 同帧尾随数字选词（Digit1）与 Shift 切中英文
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    (globalThis as Record<string, unknown>).window = {
        addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: (...args: unknown[]) => void) => {
            listeners.get(type)?.delete(fn);
        },
    };
    try {
        // 触发键盘模块注册全局监听
        isImeComposing({ key: "a" });
        if (listeners.has("compositionstart")) {
            for (const fn of listeners.get("compositionstart")!) fn();
            assert.equal(isImeComposing({ key: "1", code: "Digit1" }), true);
            for (const fn of listeners.get("compositionend")!) fn();
            // compositionend 同帧紧跟的搜狗/微软拼音数字选词键或 Shift 键必须识别为 IME 尾随事件
            assert.equal(isImeComposing({ key: "1", code: "Digit1", shiftKey: true }), true);

            for (const fn of listeners.get("compositionstart")!) fn();
            for (const fn of listeners.get("compositionend")!) fn();
            assert.equal(isImeComposing({ key: "Shift", code: "ShiftLeft" }), true);
        }
    } finally {
        resetImeCompositionState();
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else (globalThis as Record<string, unknown>).window = prevWindow;
    }

    // 3. Windows 鼠标中键（button === 1）在画布背景与节点上均拦截原生自动滚屏圆标，在弹窗内放行
    assert.equal(shouldSuppressMiddleClickAutoscroll({ button: 1, target: { closest: () => null } as unknown as EventTarget }), true);
    assert.equal(shouldSuppressMiddleClickAutoscroll({ button: 0, target: { closest: () => null } as unknown as EventTarget }), false);
    assert.equal(
        shouldSuppressMiddleClickAutoscroll({
            button: 1,
            target: { closest: (sel: string) => (sel.includes("dialog") ? ({} as Element) : null) } as unknown as EventTarget,
        }),
        false,
    );

    // 4. Windows 物理刻度滚轮（deltaMode === 1 行模式 & Ctrl + ±120 像素刻度）步进平滑（~1.12x-1.17x），绝不发生 200% 跳帧
    const lineWheel = normalizeWheelDelta({ deltaX: 0, deltaY: -3, deltaMode: 1 });
    assert.equal(lineWheel.dy, -96);
    const factorLineMode = computeWheelZoomFactor({ deltaX: 0, deltaY: -3, deltaMode: 1 });
    assert.ok(factorLineMode > 1.1 && factorLineMode < 1.2, `line mode factor=${factorLineMode}`);

    const factorWinCtrlNotch = computeWheelZoomFactor({ deltaX: 0, deltaY: -120, deltaMode: 0, ctrlKey: true });
    assert.ok(factorWinCtrlNotch > 1.12 && factorWinCtrlNotch < 1.22, `Ctrl+wheel notch factor=${factorWinCtrlNotch}`);

    const factorTrackpadPinch = computeWheelZoomFactor({ deltaX: 0, deltaY: -10, deltaMode: 0, ctrlKey: true });
    assert.ok(factorTrackpadPinch > 1.08 && factorTrackpadPinch < 1.1, `trackpad pinch factor=${factorTrackpadPinch}`);
});

test("Windows CRLF (\\r\\n) 多行分镜提示词粘贴、全角数字 @图 １ 与 contentEditable 块级 DIV 换行防粘连解析", () => {
    const refs = [
        { nodeId: "node-img-1", label: "@图片 1", kind: "image" as const, title: "主角设定.png" },
        { nodeId: "node-img-2", label: "@图片 2", kind: "image" as const, title: "雨夜街道.png" },
        { nodeId: "node-aud-1", label: "@音频 1", kind: "audio" as const, title: "旁白.wav" },
        { nodeId: "node-vid-1", label: "@视频 1", kind: "video" as const, title: "参考运镜.mp4" },
    ];

    // 1. 直接含 Windows \r\n 换行与全角数字的提示词：100% 精确命中对应槽位，且绝不跨行吞字或误连下一行行号
    const crlfPrompt = "1. 开场：@图 1\r\n2. 场景：@图片 02\r\n3. 声音：＠音频 １\r\n4. 动势：@视频一\r\n";
    const bound = bindMentions(crlfPrompt, refs);
    assert.equal(
        bound,
        "1. 开场：@[node:node-img-1]\r\n2. 场景：@[node:node-img-2]\r\n3. 声音：@[node:node-aud-1]\r\n4. 动势：@[node:node-vid-1]\r\n",
    );

    const resolved = resolveMentions(crlfPrompt, [
        { type: "image", nodeId: "node-img-1" },
        { type: "image", nodeId: "node-img-2" },
        { type: "audio", nodeId: "node-aud-1" },
        { type: "video", nodeId: "node-vid-1" },
    ]);
    assert.equal(resolved, "1. 开场：@图片1\r\n2. 场景：@图片2\r\n3. 声音：@音频1\r\n4. 动势：@视频1\r\n");

    // 2. 生图参考提示词归一化同样兼容 \r\n 与全角数字
    assert.equal(
        normalizeLooseImageReferenceMentions("参考 @图 １\r\n融合 @图片02\r\n联系 a@img1.com", 2),
        "参考 图片1\r\n融合 图片2\r\n联系 a@img1.com",
    );

    // 3. @ 下拉菜单搜索兼容全角数字输入
    assert.equal(filterResourceMentionCandidates(refs, "图 ２")[0]?.nodeId, "node-img-2");

    // 4. Chromium contentEditable 粘贴多行 Windows CRLF 文本生成 <div> 子块时：
    // 绝不把第一行末尾「@图 1」与第二行开头「2. 特写」粘连成错误的「@图 12」！
    assert.equal(normalizePastedPromptText("第一行 @图 1\r\n2. 第二行 @图 2\r\n"), "第一行 @图 1\n2. 第二行 @图 2\n");

    const simulatedChromiumContentEditable = {
        childNodes: [
            { nodeType: 3, textContent: "1. 远景 @图 1" },
            { nodeType: 1, tagName: "DIV", childNodes: [{ nodeType: 3, textContent: "2. 特写 @图 2" }] },
            { nodeType: 1, tagName: "DIV", childNodes: [{ nodeType: 1, tagName: "BR", childNodes: [] }] },
            { nodeType: 1, tagName: "DIV", childNodes: [{ nodeType: 3, textContent: "3. 收尾 @音频 1" }] },
        ],
    };
    const serialized = serializePromptEditorDom(simulatedChromiumContentEditable);
    assert.equal(serialized, "1. 远景 @图 1\n2. 特写 @图 2\n\n3. 收尾 @音频 1");
    assert.equal(
        bindMentions(serialized, refs),
        "1. 远景 @[node:node-img-1]\n2. 特写 @[node:node-img-2]\n\n3. 收尾 @[node:node-aud-1]",
    );
});

test("Windows 桌面版主进程加固：Defender 瞬态锁 EPERM/EBUSY 退避重试、热更新 swap 原子回滚、盘符大小写无关校验与防节流配置", () => {
    // 1. files.cjs renameSyncWithRetry 在连续遭遇 EPERM -> EBUSY -> EACCES 瞬态锁时退避重试成功
    let attempts = 0;
    const delays: number[] = [];
    windowsFiles.renameSyncWithRetry(
        "C:\\tmp\\.part",
        "C:\\tmp\\target.json",
        6,
        () => {
            attempts += 1;
            if (attempts <= 3) {
                const code = attempts === 1 ? "EPERM" : attempts === 2 ? "EBUSY" : "EACCES";
                throw Object.assign(new Error(code), { code });
            }
        },
        (ms) => delays.push(ms),
    );
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [15, 30, 60]);

    // 非文件锁错误（如 ENOENT）立即抛出不盲目重试
    let enoentCalls = 0;
    assert.throws(() => {
        windowsFiles.renameSyncWithRetry(
            "a",
            "b",
            6,
            () => {
                enoentCalls += 1;
                throw Object.assign(new Error("missing"), { code: "ENOENT" });
            },
            () => {},
        );
    }, /missing/);
    assert.equal(enoentCalls, 1);

    // 2. updates.cjs swap 在 Windows Defender 锁住 desktop 目录抛 EPERM/EBUSY 时自动退避重试完成替换
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cger-win-swap-"));
    try {
        const oldDir = path.join(tmpRoot, "desktop");
        const freshDir = path.join(tmpRoot, "fresh-desktop");
        const backupDir = path.join(tmpRoot, "backup-desktop");
        fs.mkdirSync(oldDir);
        fs.writeFileSync(path.join(oldDir, "ver.txt"), "1.4.4");
        fs.mkdirSync(freshDir);
        fs.writeFileSync(path.join(freshDir, "ver.txt"), "1.4.5");

        let lockCount = 0;
        const flakyRename = (from: string, to: string) =>
            desktopUpdates.renameSyncWithRetry(
                from,
                to,
                6,
                (a, b) => {
                    if (lockCount < 2) {
                        lockCount += 1;
                        throw Object.assign(new Error("Defender scanning"), { code: lockCount === 1 ? "EPERM" : "EBUSY" });
                    }
                    fs.renameSync(a, b);
                },
                () => {},
            );

        desktopUpdates.swap([[oldDir, freshDir, backupDir]], () => {
            assert.equal(fs.readFileSync(path.join(oldDir, "ver.txt"), "utf8"), "1.4.5");
        }, flakyRename);
        assert.equal(lockCount, 2);
        assert.equal(fs.readFileSync(path.join(oldDir, "ver.txt"), "utf8"), "1.4.5");
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 3. Windows 盘符大小写不一致（d:\... vs D:\...）通过 path.win32.relative 判定为同一目录，而跨盘符严密拦截
    assert.equal(
        path.win32.relative(
            "D:\\Users\\director\\.codex\\generated_images\\thread-1",
            "d:\\Users\\director\\.codex\\generated_images\\thread-1",
        ),
        "",
    );
    assert.notEqual(
        path.win32.relative("C:\\Users\\director\\.codex", "D:\\Users\\director\\.codex"),
        "",
    );

    // 4. 静态审计 apps/web/windows/main.cjs 与 apps/web/mac/subscriptions.cjs 关键 Windows 真机红线配置
    const mainCjs = fs.readFileSync(path.resolve(import.meta.dirname, "../../../apps/web/windows/main.cjs"), "utf8");
    assert.ok(mainCjs.includes("backgroundThrottling:false"), "Windows BrowserWindow 必须禁用后台节流");
    assert.ok(mainCjs.includes("canvas:system-resume"), "Windows 恢复/解锁必须向画布广播唤醒信号");
    assert.ok(mainCjs.includes("taskkill.exe"), "Windows 退出/停止任务必须用 taskkill /T /F 清理进程树");
    assert.ok(!mainCjs.includes("path.join(process.env.SystemRoot,"), "SystemRoot 必须具备空值回退");

    const subsCjs = fs.readFileSync(path.resolve(import.meta.dirname, "../../../apps/web/mac/subscriptions.cjs"), "utf8");
    assert.ok(subsCjs.includes('path.relative(realDir, dir) === ""'), "Codex 生图目录校验必须兼容 Windows 盘符大小写");
    assert.ok(subsCjs.includes("taskkill.exe"), "Windows 订阅子进程清理必须覆盖进程树");
});
