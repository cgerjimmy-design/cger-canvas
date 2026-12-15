import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { applyOps } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { nodeDuplicate } from "@infinite-canvas/plugin-sdk/builtin";
import { createMemoryCollection, createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";

const adapter = createMemoryStorage();
initializeStorage(adapter);

const { isEditableEventTarget, isImeComposing, isPlainEnterKey, resetImeCompositionState } = await import("../src/lib/keyboard-event");
const { CanvasSession, sanitizeViewport } = await import("../src/lib/canvas/canvas-session");
const { createCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
const { registerCanvasClipboard } = await import("../src/lib/canvas/clipboard");
const { registerCanvasNodeActions } = await import("../src/lib/canvas/node-actions");
const { hostActions } = await import("../src/lib/canvas/host-actions");
const { executeCommand } = await import("../src/lib/plugins/commands");
const { setPluginCanvas } = await import("../src/lib/plugins/runtime");
const { workspaceBinding } = await import("../src/lib/plugins/registry");
const { fitViewportForNodes, focusViewportForNode } = await import("../src/lib/canvas/canvas-node-geometry");
const { fitNodeSize, nodeSizeFromRatio } = await import("../src/lib/canvas/canvas-node-size");
const { parseAspectRatio, parsePixelSize } = await import("../src/lib/media-size");
const { getThumbnailDimensions } = await import("../src/lib/image-thumbnail");
const { alignCanvasNodes, autoArrangeCanvasNodes, distributeCanvasNodes } = await import("../src/lib/canvas/canvas-layout");
const {
    SHARE_MEDIA_MIME_PATTERN,
    buildSanitizedShareHtml,
    escapeInlineJsonForHtml,
    planShare,
    renderShareHtmlFromAssets,
    sanitizeShareText,
} = await import("../src/lib/canvas/share");
const { shareViewerTemplate } = await import("../src/lib/canvas/share-viewer-template");
const {
    activeQuery,
    bindMentions,
    filterResourceMentionCandidates,
    hasExplicitImageMention,
    mentionLabel,
    parseMentionIndex,
    resolveMentions,
} = await import("../src/lib/canvas/linked-media");
const {
    buildLinkSortedMediaOps,
    buildReorderNodeReferencesOps,
    compareCanvasMediaNodes,
    compareNaturalNames,
    resolveMediaLinkingPlan,
    sortFilesNaturally,
} = await import("../src/lib/canvas/media-sort-link");
const { buildImageReferencePromptText } = await import("../src/lib/image-reference-prompt");

function makeNode(id: string, overrides: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Text,
        title: id,
        position: { x: 0, y: 0 },
        width: 240,
        height: 180,
        metadata: {},
        ...overrides,
    };
}

async function createSessionFixture(initialNodes: CanvasNodeData[] = [makeNode("n1")]) {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const id = store.getState().importProject({ nodes: initialNodes, connections: [] });
    // Overwrite IDs to match deterministic test expectations
    store.getState().updateProject(id, { nodes: initialNodes, connections: [] });
    await store.getState().flush(id);
    const session = new CanvasSession({ project: store.getState().openProject(id)!, store: store.getState() });
    const scope = { ...workspaceBinding, kind: "project" as const, projectId: id, signal: session.signal };
    setPluginCanvas(session);
    return { session, scope, store, projectId: id };
}

test("IME 组词状态与可编辑焦点守卫覆盖 229、Shadow DOM、contenteditable 与弹窗", () => {
    resetImeCompositionState();
    assert.equal(isImeComposing({ key: "Backspace", isComposing: true }), true);
    assert.equal(isImeComposing({ key: "Backspace", nativeEvent: { isComposing: true } }), true);
    assert.equal(isImeComposing({ key: " ", keyCode: 229 }), true);
    assert.equal(isImeComposing({ key: "Enter", which: 229 }), true);
    assert.equal(isImeComposing({ key: "Process" }), true);
    assert.equal(isImeComposing({ key: "Backspace", isComposing: false, keyCode: 8 }), false);

    assert.equal(isPlainEnterKey({ key: "Enter" }), true);
    assert.equal(isPlainEnterKey({ key: "Enter", shiftKey: true }), false);
    assert.equal(isPlainEnterKey({ key: "Enter", keyCode: 229 }), false);

    const fakeElement = (tagName: string, attrs: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
        ({
            nodeType: 1,
            tagName,
            getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
            hasAttribute: (name: string) => name in attrs,
            parentElement: null,
            ...extra,
        }) as unknown as Element;

    // Bare <div contenteditable=""> and plaintext-only
    assert.equal(isEditableEventTarget({ target: fakeElement("DIV", { contenteditable: "" }) }), true);
    assert.equal(isEditableEventTarget({ target: fakeElement("DIV", { contenteditable: "plaintext-only" }) }), true);
    assert.equal(isEditableEventTarget({ target: fakeElement("DIV", { contenteditable: "false" }) }), false);

    // Shadow DOM retargeted event where inner <input> is only visible in composedPath()
    const shadowHost = fakeElement("CUSTOM-WIDGET");
    const shadowInput = fakeElement("INPUT");
    assert.equal(
        isEditableEventTarget({
            target: shadowHost,
            composedPath: () => [shadowInput, shadowHost],
        }),
        true,
    );

    // Dialog & canvas ignore flags
    const dialogDiv = fakeElement("DIV", { role: "dialog" });
    assert.equal(isEditableEventTarget({ target: dialogDiv }, { includeDialogs: false }), false);
    assert.equal(isEditableEventTarget({ target: dialogDiv }, { includeDialogs: true }), true);

    const buttonEl = fakeElement("BUTTON");
    assert.equal(isEditableEventTarget({ target: buttonEl }, { includeButtons: false }), false);
    assert.equal(isEditableEventTarget({ target: buttonEl }, { includeButtons: true }), true);
});

test("视口与尺寸比例兜底防 NaN / Infinity / 0 白屏崩溃", async (t) => {
    assert.deepEqual(sanitizeViewport({ x: Number.NaN, y: Number.POSITIVE_INFINITY, k: 0 }), { x: 0, y: 0, k: 1 });
    assert.deepEqual(sanitizeViewport({ x: 120, y: -80, k: -3 }), { x: 120, y: -80, k: 1 });
    assert.deepEqual(sanitizeViewport({ x: 10, y: 20, k: 999 }), { x: 10, y: 20, k: 5 });

    // CanvasSession must not throw when opened with corrupted stored viewport
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const pid = store.getState().createProject("损坏视口测试");
    const rawProject = store.getState().openProject(pid)!;
    const session = new CanvasSession({
        project: { ...rawProject, viewport: { x: Number.NaN, y: 0, k: 0 } },
        store: store.getState(),
    });
    t.after(() => session.close());
    assert.deepEqual(session.getSnapshot().viewport, { x: 0, y: 0, k: 1 });

    // focusViewportForNode & fitViewportForNodes with 0/NaN dimensions
    const focusVp = focusViewportForNode({ position: { x: Number.NaN, y: 0 }, width: 0, height: -10 }, { width: 0, height: 0 });
    assert.ok(Number.isFinite(focusVp.x) && Number.isFinite(focusVp.y) && Number.isFinite(focusVp.k) && focusVp.k >= 0.05);

    const fitEmpty = fitViewportForNodes([], { width: 0, height: 0 });
    assert.ok(Number.isFinite(fitEmpty.x) && Number.isFinite(fitEmpty.y) && fitEmpty.k === 1);

    const fitZero = fitViewportForNodes([{ position: { x: 100, y: 200 }, width: 0, height: 0 }], { width: 1280, height: 720 });
    assert.ok(Number.isFinite(fitZero.x) && Number.isFinite(fitZero.y) && fitZero.k >= 0.05 && fitZero.k <= 1.25);

    // Media & thumbnail ratio guards
    const fitted = fitNodeSize(Number.NaN, 0, 640, 640);
    assert.ok(Number.isFinite(fitted.width) && fitted.width > 0 && Number.isFinite(fitted.height) && fitted.height > 0);
    assert.deepEqual(parsePixelSize("1920×1080"), { width: 1920, height: 1080 });
    assert.equal(parsePixelSize("0x1080"), null);
    assert.deepEqual(parseAspectRatio("16/9"), { width: 16, height: 9 });
    assert.equal(parseAspectRatio("0:9"), null);
    const ratioBox = nodeSizeFromRatio("16/9", 320, 320);
    assert.ok(ratioBox && Number.isFinite(ratioBox.width) && Number.isFinite(ratioBox.height));
    const thumb = getThumbnailDimensions(0, Number.NaN);
    assert.deepEqual(thumb, { width: 1, height: 1 });
});

test("生图/生视频进行中打组并撤销：保留最新生成结果且绝不残留悬空 groupId", async (t) => {
    const { session } = await createSessionFixture([
        makeNode("shot1", { position: { x: 0, y: 0 } }),
        makeNode("shot2", { position: { x: 300, y: 0 } }),
    ]);
    t.after(async () => {
        setPluginCanvas(null);
        await session.close();
    });
    const ui = { kind: "ui" as const };

    // 1. Start generation on shot1
    session.transact(
        [{ type: "update_node", id: "shot1", metadata: { status: "loading", generationSubmittedAt: 1700000100, content: "" } }],
        { source: ui },
    );
    // 2. While shot1 is generating, user groups shot1 & shot2 (mutates shot1.metadata.groupId = "grp1")
    session.transact([{ type: "group_nodes", ids: ["shot1", "shot2"], id: "grp1", title: "分镜组" }], { source: ui });
    // 3. Generation finishes while shot1 is inside grp1
    session.updateDocument(
        (graph) => ({
            ...graph,
            nodes: graph.nodes.map((n) =>
                n.id === "shot1"
                    ? { ...n, metadata: { ...n.metadata, status: "success", content: "生成完毕的剧本台词" } }
                    : n,
            ),
        }),
        { source: { kind: "system", id: "generation" }, history: false },
    );
    assert.equal(session.getSnapshot().nodes.find((n) => n.id === "shot1")?.metadata?.content, "生成完毕的剧本台词");

    // 4. Undo grouping: grp1 disappears, shot1 MUST keep "生成完毕的剧本台词" AND must NOT have dangling groupId="grp1"
    const afterUndoGroup = session.undo(ui);
    const restoredShot1 = afterUndoGroup.nodes.find((n) => n.id === "shot1")!;
    assert.equal(restoredShot1.metadata?.content, "生成完毕的剧本台词");
    assert.equal(restoredShot1.metadata?.groupId, undefined);
    // Subsequent transact must succeed without GROUP_MEMBER_INVALID
    session.transact([{ type: "move_nodes", items: [{ id: "shot1", x: 40, y: 50 }] }], { source: ui });
    assert.deepEqual(session.getSnapshot().nodes.find((n) => n.id === "shot1")?.position, { x: 40, y: 50 });
});

test("分组复制粘贴与节点重复复制：自动包含组内成员、重映射引用并阶梯偏移防重叠", async (t) => {
    const initialNodes: CanvasNodeData[] = [
        makeNode("g1", { type: CanvasNodeType.Group, title: "第一场", position: { x: 100, y: 100 }, width: 620, height: 300 }),
        makeNode("c1", { position: { x: 120, y: 140 }, metadata: { groupId: "g1", content: "角色设定" } }),
        makeNode("c2", {
            position: { x: 400, y: 140 },
            metadata: { groupId: "g1", prompt: "参考 @[node:c1] 生成镜头", composerContent: "参考 @[node:c1] 生成镜头" },
        }),
    ];
    const { session, scope } = await createSessionFixture(initialNodes);
    session.transact([{ type: "connect_nodes", connection: { id: "e1", fromNodeId: "c1", toNodeId: "c2" } }], {
        source: { kind: "ui" },
    });
    const disposeClipboard = registerCanvasClipboard(session);
    const disposeNodeActions = registerCanvasNodeActions(session, () => {});
    t.after(async () => {
        disposeClipboard();
        disposeNodeActions();
        setPluginCanvas(null);
        await session.close();
    });

    // Copy only group ID "g1" -> must include g1, c1, c2 and internal connection e1
    await hostActions.canvasCopyToClipboard({ nodeIds: ["g1"] });
    const paste1 = await hostActions.canvasPasteFromClipboard({ position: { x: 410, y: 250 } });
    assert.equal(paste1.nodes.length, 6);
    const pastedGroup = paste1.nodes.find((n) => n.type === CanvasNodeType.Group && n.id !== "g1")!;
    const pastedMembers = paste1.nodes.filter((n) => n.metadata?.groupId === pastedGroup.id);
    assert.equal(pastedMembers.length, 2);
    // First paste at exact center of g1 (410, 250) would overlap (100, 100), so it must stagger!
    assert.notDeepEqual(pastedGroup.position, { x: 100, y: 100 });
    // @[node:c1] reference inside c2 must be remapped to the new c1 ID
    const newC1 = pastedMembers.find((n) => n.title.startsWith("c1"))!;
    const newC2 = pastedMembers.find((n) => n.title.startsWith("c2"))!;
    assert.match(newC2.metadata?.prompt ?? "", new RegExp(`@\\[node:${newC1.id}\\]`));
    assert.ok(paste1.connections.some((e) => e.fromNodeId === newC1.id && e.toNodeId === newC2.id));

    // Repeated paste at the exact same position must stagger again instead of stacking on paste1
    const paste2 = await hostActions.canvasPasteFromClipboard({ position: { x: 410, y: 250 } });
    assert.equal(paste2.nodes.length, 9);
    const thirdGroup = paste2.nodes.find((n) => n.type === CanvasNodeType.Group && n.id !== "g1" && n.id !== pastedGroup.id)!;
    assert.notDeepEqual(thirdGroup.position, pastedGroup.position);

    // Duplicate single node twice -> second copy staggers instead of overlapping first copy
    await executeCommand(nodeDuplicate, { nodeId: "c1" }, { scope, session });
    const afterDup1 = session.getSnapshot().nodes.filter((n) => n.title === "c1 Copy");
    assert.equal(afterDup1.length, 3); // paste1 + paste2 + dup1
    await executeCommand(nodeDuplicate, { nodeId: "c1" }, { scope, session });
    const afterDup2 = session.getSnapshot().nodes.filter((n) => n.title === "c1 Copy");
    assert.equal(afterDup2.length, 4); // paste1 + paste2 + dup1 + dup2
    const coords = new Set(afterDup2.map((n) => `${n.position.x},${n.position.y}`));
    assert.equal(coords.size, afterDup2.length);
});

test("多选对齐、等距分布与 DAG 一键自动排版（保持组与成员原子同步移动）", () => {
    const nodes: CanvasNodeData[] = [
        makeNode("a", { position: { x: 520, y: 310 }, width: 200, height: 120 }),
        makeNode("b", { position: { x: 80, y: 40 }, width: 200, height: 120 }),
        makeNode("c", { position: { x: 900, y: 180 }, width: 200, height: 120 }),
        makeNode("grp", { type: CanvasNodeType.Group, position: { x: 1200, y: 100 }, width: 400, height: 300 }),
        makeNode("member", { position: { x: 1240, y: 150 }, width: 160, height: 100, metadata: { groupId: "grp" } }),
    ];

    const leftPatches = alignCanvasNodes(nodes, new Set(["a", "b", "c"]), "left");
    const afterLeft = applyOps({ nodes, connections: [] }, [{ type: "move_nodes", items: leftPatches }]);
    assert.equal(afterLeft.nodes.find((n) => n.id === "a")!.position.x, 80);
    assert.equal(afterLeft.nodes.find((n) => n.id === "b")!.position.x, 80);
    assert.equal(afterLeft.nodes.find((n) => n.id === "c")!.position.x, 80);

    const distPatches = distributeCanvasNodes(nodes, new Set(["a", "b", "c"]), "horizontal");
    const afterDist = applyOps({ nodes, connections: [] }, [{ type: "move_nodes", items: distPatches }]);
    const xs = ["b", "a", "c"].map((id) => afterDist.nodes.find((n) => n.id === id)!.position.x);
    assert.equal(xs[1] - xs[0], xs[2] - xs[1]);

    // DAG layout: b -> a -> grp (with both grp and member selected: member must move via grp delta, keeping relative offset 40,50)
    const connections = [
        { id: "e1", fromNodeId: "b", toNodeId: "a" },
        { id: "e2", fromNodeId: "a", toNodeId: "member" },
    ];
    const dagPatches = autoArrangeCanvasNodes(nodes, connections);
    assert.equal(dagPatches.some((p) => p.id === "member"), false);
    const arranged = applyOps({ nodes, connections }, [{ type: "move_nodes", items: dagPatches }]);
    const posB = arranged.nodes.find((n) => n.id === "b")!.position;
    const posA = arranged.nodes.find((n) => n.id === "a")!.position;
    const posGrp = arranged.nodes.find((n) => n.id === "grp")!.position;
    const posMember = arranged.nodes.find((n) => n.id === "member")!.position;
    assert.ok(posB.x < posA.x && posA.x < posGrp.x);
    assert.equal(posMember.x - posGrp.x, 40);
    assert.equal(posMember.y - posGrp.y, 50);
});

test("静态分享 HTML 导出：防 </script> XSS、彻底脱敏密钥与路径、无 MIME 魔数识别与模板一致性", async () => {
    const htmlPath = fileURLToPath(new URL("../src/lib/canvas/share-viewer.html", import.meta.url));
    const diskHtml = readFileSync(htmlPath, "utf8");
    assert.equal(diskHtml, shareViewerTemplate);
    assert.ok(diskHtml.includes(SHARE_MEDIA_MIME_PATTERN.source));

    // 1. </script>, <!--, -->, and U+2028/U+2029 escaping round-trips cleanly via JSON.parse
    const payload = {
        evil: "</script><script>window.XSS=1</script><!--comment-->\u2028\u2029",
    };
    const escaped = escapeInlineJsonForHtml(payload);
    assert.equal(escaped.includes("</script>"), false);
    assert.equal(escaped.includes("<!--"), false);
    assert.equal(escaped.includes("-->"), false);
    assert.equal(escaped.includes("\u2028"), false);
    assert.equal(escaped.includes("\u2029"), false);
    assert.deepEqual(JSON.parse(escaped), payload);

    // 2. Credential & path sanitization
    const dirty = [
        "正常分镜描述：落日下的海面",
        "key=sk-proj-1234567890abcdef",
        "SecretAccessKey: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "阿里云 LTAI5t9876543210abcd",
        "本地路径 /Volumes/StudioDisk/secret/project.json 与 C:\\Users\\admin\\key.txt",
        "私有接口 https://relay.private.example.com/v1/chat",
    ].join("\n");
    const cleaned = sanitizeShareText(dirty);
    assert.ok(cleaned.includes("正常分镜描述：落日下的海面"));
    assert.equal(/sk-proj-|wJalrXUtnFEMI|LTAI5t|\/Volumes\/zy|C:\\Users|relay\.private/.test(cleaned), false);

    // 3. End-to-end buildSanitizedShareHtml with PNG magic bytes stored without Blob MIME type + XSS title/text
    const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    await adapter.images.setItem("image:magic-png", new Blob([pngBytes])); // empty blob.type!

    const graph = {
        nodes: [
            makeNode("t1", {
                title: "分镜</script><script>alert(1)</script>",
                metadata: {
                    content: "对白正文\napiKey: sk-secret1234567890",
                    prompt: "提示词 AKIAIOSFODNN7EXAMPLE @[node:img1]",
                    model: "private-channel-id::gpt-image-1",
                },
            }),
            makeNode("img1", {
                type: CanvasNodeType.Image,
                title: "夕阳海面",
                position: { x: 360, y: 0 },
                metadata: {
                    storageKey: "image:magic-png",
                    status: "success",
                },
            }),
        ],
        connections: [{ id: "c1", fromNodeId: "t1", toNodeId: "img1" }],
    };

    const result = await buildSanitizedShareHtml(graph, "落日</script>测试", {
        text: true,
        prompt: true,
        params: true,
    });
    assert.equal(result.stepCount, 2);
    assert.equal(result.mediaCount, 1);
    assert.equal(result.html.includes("<script>alert(1)</script>"), false);
    assert.equal(/sk-secret|AKIAIOSFODNN7EXAMPLE|private-channel-id/.test(result.html), false);
    assert.ok(result.html.includes("connect-src 'none'"));
    assert.ok(result.html.includes('"type":"image/png"'));

    // Extract <script id="snapshot" type="application/json"> and confirm valid JSON
    const snapshotMatch = result.html.match(/<script id="snapshot" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(snapshotMatch);
    const parsedSnapshot = JSON.parse(snapshotMatch[1]);
    assert.equal(parsedSnapshot.steps.length, 2);

    // Verify renderShareHtmlFromAssets rejects non-base64 injection in chunk payload
    const plan = planShare(graph, "测试", { scope: "all", text: true, prompt: false, params: false });
    assert.throws(() =>
        renderShareHtmlFromAssets(plan.page, [{ type: "image/png", base64Chunks: ["</script><script>evil()"] }]),
    );
});

test("智能文件名自然排序：兼容前导零 01 < 2 < 10、中文序号 图一..图二十 及无标题画布坐标回退", () => {
    const messyFiles = [
        { name: "10_特写.png" },
        { name: "2_中景.png" },
        { name: "01_全景.png" },
        { name: "20_结尾.png" },
        { name: "03_近景.png" },
    ];
    assert.deepEqual(
        sortFilesNaturally(messyFiles).map((f) => f.name),
        ["01_全景.png", "2_中景.png", "03_近景.png", "10_特写.png", "20_结尾.png"],
    );

    const chineseNumbered = [
        { name: "图二十_全景.webp" },
        { name: "图十_过肩.webp" },
        { name: "图二_男主.webp" },
        { name: "图十二_道具.webp" },
        { name: "图一_女主.webp" },
        { name: "图3_反派.webp" },
    ];
    assert.deepEqual(
        sortFilesNaturally(chineseNumbered).map((f) => f.name),
        ["图一_女主.webp", "图二_男主.webp", "图3_反派.webp", "图十_过肩.webp", "图十二_道具.webp", "图二十_全景.webp"],
    );

    assert.ok(compareNaturalNames("第一镜_雨夜", "第2镜_车站") < 0);
    assert.ok(compareNaturalNames("第2镜_车站", "第十镜_列车") < 0);

    // 默认无标题节点回退画布阅读序（上→下，同行左→右）
    const untitledNodes = [
        makeNode("n-bottom", { type: CanvasNodeType.Image, title: "图片", position: { x: 100, y: 400 } }),
        makeNode("n-top-right", { type: CanvasNodeType.Image, title: "图片", position: { x: 450, y: 60 } }),
        makeNode("n-top-left", { type: CanvasNodeType.Image, title: "图片", position: { x: 80, y: 50 } }),
    ];
    const sortedUntitled = [...untitledNodes].sort(compareCanvasMediaNodes);
    assert.deepEqual(sortedUntitled.map((n) => n.id), ["n-top-left", "n-top-right", "n-bottom"]);
});

test("宽松 @图 1 / @图片02 / ＠音频 1 / @视频一 双向引用解析、实时多位数输入保护与防误伤邮箱边界", () => {
    assert.equal(parseMentionIndex("01"), 1);
    assert.equal(parseMentionIndex("一"), 1);
    assert.equal(parseMentionIndex("两"), 2);
    assert.equal(parseMentionIndex("十"), 10);
    assert.equal(parseMentionIndex("十二"), 12);
    assert.equal(parseMentionIndex("二十"), 20);
    assert.equal(parseMentionIndex("三十五"), 35);

    const refs = [
        { nodeId: "img-a", kind: "image" as const, label: mentionLabel("image", 1), title: "01_女主.png" },
        { nodeId: "img-b", kind: "image" as const, label: mentionLabel("image", 2), title: "02_男主.png" },
        { nodeId: "img-j", kind: "image" as const, label: mentionLabel("image", 3), title: "03_场景.png" },
        { nodeId: "vid-a", kind: "video" as const, label: mentionLabel("video", 1), title: "运镜01.mp4" },
        { nodeId: "vid-b", kind: "video" as const, label: mentionLabel("video", 2), title: "运镜02.mp4" },
        { nodeId: "aud-a", kind: "audio" as const, label: mentionLabel("audio", 1), title: "旁白01.mp3" },
    ];

    // 1. 粘贴含中英文空格、前导零、全角＠、中文数字、声音/语音别名，且包含邮箱与「@图一两个人」紧邻量词边界
    const rawScript =
        "让 @图 1 和 @图片02 在 @图三 站台相遇，参考 @视频 1 与 @视频二 的推轨，配合 ＠音频 1（或 @声音 1）对白；联系导演 foo@img1.com 或 staff_2@video1.org，镜头里 @图一两个人 并肩行走。";
    const bound = bindMentions(rawScript, refs);

    assert.ok(bound.includes("@[node:img-a]"));
    assert.ok(bound.includes("@[node:img-b]"));
    assert.ok(bound.includes("@[node:img-j]"));
    assert.ok(bound.includes("@[node:vid-a]"));
    assert.ok(bound.includes("@[node:vid-b]"));
    assert.ok(bound.includes("@[node:aud-a]"));
    // 邮箱绝不被误伤替换！
    assert.ok(bound.includes("foo@img1.com"));
    assert.ok(bound.includes("staff_2@video1.org"));
    // 「@图一两个人」精准只吃掉 @图一，完整保留后续「两个人」！
    assert.ok(bound.includes("@[node:img-a]两个人"));

    // 2. 实时键入多位数保护：连接了 12 张图时，末尾正在输入的 "@图 1" 暂缓转换以便继续敲 "0" 变成 "@图 10"；粘贴/提交（默认 false）立即转换
    const twelveImageRefs = Array.from({ length: 12 }, (_, idx) => ({
        nodeId: `im-${idx + 1}`,
        kind: "image" as const,
        label: mentionLabel("image", idx + 1),
    }));
    assert.equal(bindMentions("请参考 @图 1", twelveImageRefs, { preserveTrailingPartialNumber: true }), "请参考 @图 1");
    assert.equal(bindMentions("请参考 @图 1 ", twelveImageRefs, { preserveTrailingPartialNumber: true }), "请参考 @[node:im-1] ");
    assert.equal(bindMentions("请参考 @图 10", twelveImageRefs, { preserveTrailingPartialNumber: true }), "请参考 @[node:im-10]");
    assert.equal(bindMentions("请参考 @图 1", twelveImageRefs), "请参考 @[node:im-1]");

    // 3. 提交前 resolveMentions 最终兜底（即便纯文本直接送入也能解析所有宽松别名，同时放行邮箱）
    const resolved = resolveMentions(
        "参考 @图 1、@图片 02、@音频一 与 @视频 2，反馈至 test@img1.com",
        [
            { type: "image", nodeId: "img-a" },
            { type: "image", nodeId: "img-b" },
            { type: "video", nodeId: "vid-a" },
            { type: "video", nodeId: "vid-b" },
            { type: "audio", nodeId: "aud-a" },
        ],
    );
    assert.equal(resolved, "参考 @图片1、@图片2、@音频1 与 @视频2，反馈至 test@img1.com");
    assert.equal(hasExplicitImageMention("请联系 foo@img1.com"), false);
    assert.equal(hasExplicitImageMention("请参考 @图 1 的构图"), true);

    // 4. @ 下拉菜单支持带空格的中文输入法查询（如 "@图 1"、"@音频 1"、"@视频 二"）
    const activeMatch = activeQuery.exec("画面中 @图 1");
    assert.equal(activeMatch?.[1], "图 1");
    assert.deepEqual(
        filterResourceMentionCandidates(refs, "图 1").map((r) => r.nodeId),
        ["img-a"],
    );
    assert.deepEqual(
        filterResourceMentionCandidates(refs, "声音 1").map((r) => r.nodeId),
        ["aud-a"],
    );
    assert.deepEqual(
        filterResourceMentionCandidates(refs, "视频 二").map((r) => r.nodeId),
        ["vid-b"],
    );

    // 5. buildImageReferencePromptText 同步将宽松 @图 1 / @图片02 归一化为 图片1 / 图片2
    const promptWithHeader = buildImageReferencePromptText("保持 @图 1 的服装与 @图片02 的光影，邮箱 user@img1.com", [
        { id: "1", name: "a.png", type: "image/png" },
        { id: "2", name: "b.png", type: "image/png" },
    ]);
    assert.ok(promptWithHeader.includes("保持 图片1 的服装与 图片2 的光影，邮箱 user@img1.com"));
});

test("多素材一键按命名连入生成节点、先写提示词后连线自动绑定与按命名重排（单步可 Undo）", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    // 故意以打乱顺序放入节点，并在目标视频节点中预先写好含 @图 1 / @图 2 / @图 3 / @音频 1 / @视频 1 的草稿
    const initialNodes: CanvasNodeData[] = [
        makeNode("img-10", { type: CanvasNodeType.Image, title: "10_远景车站.png", metadata: { storageKey: "image:10", status: "success" } }),
        makeNode("img-2", { type: CanvasNodeType.Image, title: "2_男主特写.png", metadata: { storageKey: "image:2", status: "success" } }),
        makeNode("img-01", { type: CanvasNodeType.Image, title: "01_女主登场.png", metadata: { storageKey: "image:1", status: "success" } }),
        makeNode("aud-2", { type: CanvasNodeType.Audio, title: "音频二_环境雨声.mp3", metadata: { storageKey: "media:a2", status: "success" } }),
        makeNode("aud-1", { type: CanvasNodeType.Audio, title: "音频一_女主独白.mp3", metadata: { storageKey: "media:a1", status: "success" } }),
        makeNode("vid-ref", { type: CanvasNodeType.Video, title: "参考运镜_01.mp4", metadata: { storageKey: "media:v1", status: "success" } }),
        makeNode("target-video", {
            type: CanvasNodeType.Video,
            title: "镜头 01",
            position: { x: 700, y: 200 },
            metadata: {
                composerContent: "让 @图 1 走向 @图 2，背景是 @图片 03，跟随 @视频 1 运镜并对齐 ＠音频 1 口型与 @声音 2 环境音",
            },
        }),
    ];

    const projectId = store.getState().importProject({ nodes: initialNodes, connections: [] });
    await store.getState().flush(projectId);
    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(async () => {
        await session.close();
    });

    // 1. 选区识别：6 个已有媒体素材 + 1 个空的目标视频生成节点
    const allSelected = new Set(initialNodes.map((n) => n.id));
    const plan = resolveMediaLinkingPlan(session.getSnapshot().nodes, session.getSnapshot().connections, allSelected);
    assert.equal(plan.mode, "link-existing");
    if (plan.mode === "link-existing") {
        assert.deepEqual(plan.targets.map((n) => n.id), ["target-video"]);
        assert.equal(plan.sources.length, 6);
    }

    // 2. 一键按命名自然排序连入目标视频节点，同时将先前写好的 @图 1..3 / @音频 1..2 / @视频 1 自动绑定为真实 @[node:id]！
    const linked = buildLinkSortedMediaOps(session.getSnapshot(), {
        sourceNodeIds: ["img-10", "img-2", "img-01", "aud-2", "aud-1", "vid-ref"],
        targetNodeIds: ["target-video"],
    });
    session.transact(linked.ops, { source: { kind: "ui" } });

    const afterLink = session.getSnapshot();
    const imageIncoming = afterLink.connections
        .filter((c) => c.toNodeId === "target-video")
        .map((c) => c.fromNodeId)
        .filter((id) => id.startsWith("img-"));
    assert.deepEqual(imageIncoming, ["img-01", "img-2", "img-10"]);

    const audioIncoming = afterLink.connections
        .filter((c) => c.toNodeId === "target-video")
        .map((c) => c.fromNodeId)
        .filter((id) => id.startsWith("aud-"));
    assert.deepEqual(audioIncoming, ["aud-1", "aud-2"]);

    const updatedTarget = afterLink.nodes.find((n) => n.id === "target-video")!;
    assert.equal(
        updatedTarget.metadata?.composerContent,
        "让 @[node:img-01] 走向 @[node:img-2]，背景是 @[node:img-10]，跟随 @[node:vid-ref] 运镜并对齐 @[node:aud-1] 口型与 @[node:aud-2] 环境音",
    );

    // 单步 Undo 完整撤回连线与草稿自动绑定，单步 Redo 完整恢复
    session.undo({ kind: "ui" });
    assert.equal(session.getSnapshot().connections.length, 0);
    assert.ok(session.getSnapshot().nodes.find((n) => n.id === "target-video")!.metadata?.composerContent?.includes("@图 1"));
    session.redo({ kind: "ui" });
    assert.equal(session.getSnapshot().connections.length, 6);

    // 3. 若某个节点早先被手工乱序连线（例如先连了 img-10 再连 img-01），一键「按命名重排引用顺序」修正顺序且不破坏既有 @[node:...]
    session.transact(
        [
            { type: "add_node", node: makeNode("gen-img", { type: CanvasNodeType.Image, metadata: { composerContent: "主体 @[node:img-10] 与背景 @图 1" } }) },
            { type: "connect_nodes", connection: { id: "messy-1", fromNodeId: "img-10", toNodeId: "gen-img" } },
            { type: "connect_nodes", connection: { id: "messy-2", fromNodeId: "img-01", toNodeId: "gen-img" } },
        ],
        { source: { kind: "ui" } },
    );
    const reordered = buildReorderNodeReferencesOps(session.getSnapshot(), "gen-img");
    assert.equal(reordered.changed, true);
    session.transact(reordered.ops, { source: { kind: "ui" } });
    const genIncoming = session.getSnapshot().connections.filter((c) => c.toNodeId === "gen-img").map((c) => c.fromNodeId);
    assert.deepEqual(genIncoming, ["img-01", "img-10"]);
    assert.equal(
        session.getSnapshot().nodes.find((n) => n.id === "gen-img")!.metadata?.composerContent,
        "主体 @[node:img-10] 与背景 @[node:img-01]",
    );

    // 4. 仅选中纯媒体节点时，支持一键新建视频生成节点并按命名排好连线
    const createNew = buildLinkSortedMediaOps(session.getSnapshot(), {
        sourceNodeIds: ["img-10", "img-01", "img-2"],
        createTargetType: CanvasNodeType.Video,
    });
    assert.equal(createNew.targetNodeIds.length, 1);
    session.transact(createNew.ops, { source: { kind: "ui" } });
    const newVideoId = createNew.targetNodeIds[0];
    const newIncoming = session.getSnapshot().connections.filter((c) => c.toNodeId === newVideoId).map((c) => c.fromNodeId);
    assert.deepEqual(newIncoming, ["img-01", "img-2", "img-10"]);
});
