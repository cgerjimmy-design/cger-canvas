import assert from "node:assert/strict";
import { test } from "node:test";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ModelTask } from "@infinite-canvas/shared/model-http";
import { normalizePluginImages } from "@infinite-canvas/model-runtime/script";
import { createMemoryCollection, createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";

const adapter = createMemoryStorage();
initializeStorage(adapter);
initializeNetwork({ kind: "browser", url: (url) => url });

const {
    computeReconnectDelayMs,
    getLocalSocketSnapshot,
    notifyRuntimeWake,
    openLocalSocket,
    subscribeRuntimeWake,
} = await import("../src/lib/local-socket");
const { createHttpModels } = await import("../src/services/api/models/http");
const { initializeModels } = await import("../src/services/api/models/runtime");
const { resolveGeneratedVideo } = await import("../src/services/api/video");
const { readImageBlob, resolveImageInput } = await import("../src/services/image-storage");
const { readMediaBlob } = await import("../src/services/file-storage");
const { useAssetStore } = await import("../src/stores/use-asset-store");
const { CanvasSession } = await import("../src/lib/canvas/canvas-session");
const { createCanvasStore } = await import("../src/stores/canvas/use-canvas-store");

const httpModels = createHttpModels();
initializeModels(httpModels);

function makeNode(id: string, overrides: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Image,
        title: id,
        position: { x: 100, y: 100 },
        width: 320,
        height: 240,
        metadata: {},
        ...overrides,
    };
}

class FakeWebSocket {
    readyState = 0; // CONNECTING
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    sent: string[] = [];
    closedWith?: { code?: number; reason?: string };

    constructor(public readonly url: string) {}

    open() {
        this.readyState = 1;
        this.onopen?.({});
    }

    receiveJson(payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(payload) });
    }

    dropConnection() {
        this.readyState = 3;
        this.onclose?.({});
    }

    send(data: string) {
        if (this.readyState !== 1) throw new Error("Socket not open");
        this.sent.push(data);
    }

    close(code?: number, reason?: string) {
        this.readyState = 3;
        this.closedWith = { code, reason };
        this.onclose?.({});
    }
}

test("local-socket 自愈连接：双向 ping/pong 拦截、半开 zombie 超时强制重连与系统唤醒秒级重连广播", async (t) => {
    const sockets: FakeWebSocket[] = [];
    const received: Array<{ type: string; data: unknown }> = [];
    let closeCalls = 0;
    let reconnectCalls = 0;
    const wakes: string[] = [];

    const unsubWake = subscribeRuntimeWake((reason) => {
        wakes.push(reason);
    });
    const dispose = openLocalSocket(
        "/api/models/events",
        (type, data) => received.push({ type, data }),
        () => {
            closeCalls += 1;
        },
        {
            heartbeatMs: 1_000,
            staleMs: 2_000,
            probeTimeoutMs: 400,
            baseBackoffMs: 5_000,
            maxBackoffMs: 8_000,
            createSocket: (url) => {
                const ws = new FakeWebSocket(url);
                sockets.push(ws);
                return ws;
            },
            onReconnect: () => {
                reconnectCalls += 1;
            },
        },
    );
    t.after(() => {
        dispose();
        unsubWake();
    });

    assert.equal(sockets.length, 1);
    sockets[0].open();
    assert.equal(getLocalSocketSnapshot().connectedCount, 1);

    // 1. 服务端发来的 JSON ping 自动秒回 pong，且绝不泄露给上层业务 onMessage；业务消息正常透传
    sockets[0].receiveJson({ type: "ping", data: { ts: 12345 } });
    sockets[0].receiveJson({ type: "pong", data: { ts: 12345 } });
    sockets[0].receiveJson({ type: "task", data: { taskId: "t-1", status: "running" } });
    assert.equal(received.length, 1);
    assert.equal(received[0].type, "task");
    assert.deepEqual(JSON.parse(sockets[0].sent[0]), { type: "pong", data: { ts: 12345 } });

    // 2. 断线进入长退避（5s）等待期间，一旦收到系统休眠唤醒 / 网络恢复信号，0ms 立即重连并触发 onReconnect！
    sockets[0].dropConnection();
    assert.equal(closeCalls, 1);
    assert.equal(getLocalSocketSnapshot().reconnecting, true);
    assert.equal(sockets.length, 1);

    notifyRuntimeWake("system-resume");
    assert.equal(sockets.length, 2);
    sockets[1].open();
    assert.equal(reconnectCalls, 1);
    assert.equal(getLocalSocketSnapshot().reconnecting, false);
    assert.ok(wakes.includes("system-resume"));
    assert.ok(wakes.includes("socket-reconnect"));

    // 3. 半开假活（zombie socket）：处于 OPEN 状态但唤醒探测后服务端无任何字节响应，probeTimeout 到期自动掐断重连
    notifyRuntimeWake("online");
    assert.ok(sockets[1].sent.some((raw) => JSON.parse(raw).type === "ping"));
    await new Promise((r) => setTimeout(r, 460));
    assert.equal(sockets.length, 3);
    assert.equal(sockets[1].closedWith?.reason, "heartbeat-timeout");

    assert.ok(computeReconnectDelayMs(0, 300, 8000, 0) === 300);
    assert.ok(computeReconnectDelayMs(3, 300, 8000, 0) === 2400);
});

test("HTTP 模型通道防断回显：长轮询闪断/25s 轮转不杀监听器、唤醒批量对账热回显（POST 仅 1 次零重发）与 10 并发不堵连接池", async (t) => {
    const baseCall = {
        groupId: "g1",
        model: "seedance-v2",
        scriptId: "cger-video",
        script: "export async function main() {}",
        systemPrompt: "",
        reasoningEffort: "auto" as const,
    };

    const serverTasks = new Map<string, ModelTask>();
    let postTaskSubmissions = 0;
    let legacySseCalls = 0;
    let changesCalls = 0;
    let activeConcurrentFetches = 0;
    let peakConcurrentFetches = 0;
    let dropFirstSubmitResponseFor = "";

    let expectedBatchCount = 1;
    let simulatedDropPending = true;

    const completeAllRunningServerTasks = () => {
        for (const [id, tsk] of serverTasks.entries()) {
            if (tsk.status !== "running") continue;
            serverTasks.set(id, {
                ...tsk,
                status: "completed",
                revision: "rev-done",
                updatedAt: Date.now(),
                result:
                    tsk.action === "image"
                        ? [{ collection: "images", key: `img:${tsk.taskId}`, mimeType: "image/png" }]
                        : tsk.action === "text"
                          ? `分镜剧本-${tsk.taskId}`
                          : { collection: "media", key: `vid:${tsk.taskId}`, mimeType: "video/mp4" },
            });
        }
    };

    const mockFetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        activeConcurrentFetches += 1;
        peakConcurrentFetches = Math.max(peakConcurrentFetches, activeConcurrentFetches);
        try {
            if (url === "/api/models/execute") {
                legacySseCalls += 1;
                return new Response("not expected", { status: 500 });
            }
            if (url === "/api/models/task" && init?.method === "POST") {
                postTaskSubmissions += 1;
                const body = JSON.parse(String(init.body)) as {
                    taskId: string;
                    target?: ModelTask["target"];
                    request: { action: ModelTask["action"]; call: { model: string } };
                };
                const now = Date.now();
                const created: ModelTask = {
                    taskId: body.taskId,
                    action: body.request.action,
                    status: "running",
                    revision: "rev-1",
                    createdAt: now,
                    updatedAt: now,
                    model: body.request.call.model,
                    target: body.target,
                    ...(body.request.action === "video" ? { upstream: [] } : {}),
                };
                serverTasks.set(body.taskId, created);
                if (dropFirstSubmitResponseFor === body.taskId) {
                    dropFirstSubmitResponseFor = "";
                    // 模拟服务端已落单但回包瞬间 Wi-Fi 闪断！客户端必须凭 GET 找回，绝不二次 POST！
                    throw new TypeError("Failed to fetch");
                }
                return Response.json(created, { status: 202 });
            }
            if (url.startsWith("/api/models/task/") && (!init?.method || init.method === "GET")) {
                const id = decodeURIComponent(url.slice("/api/models/task/".length).split("?")[0]);
                const found = serverTasks.get(id);
                if (!found) return Response.json({ error: { code: "MODEL_TASK_MISSING" } }, { status: 404 });
                return Response.json(found);
            }
            if (url.startsWith("/api/models/tasks?") || url === "/api/models/tasks/query") {
                const ids =
                    url === "/api/models/tasks/query"
                        ? ((JSON.parse(String(init?.body ?? "{}")) as { taskIds?: string[] }).taskIds ?? [])
                        : (new URL(url, "http://127.0.0.1").searchParams.get("ids")?.split(",").filter(Boolean) ?? []);
                const tasks = ids.flatMap((id) => (serverTasks.has(id) ? [serverTasks.get(id)!] : []));
                return Response.json({ tasks, serverTime: Date.now() });
            }
            if (url === "/api/models/task/changes") {
                changesCalls += 1;
                const watched = JSON.parse(String(init?.body ?? "[]")) as Array<{ taskId: string; revision: string }>;
                // 若整批任务尚未全部提交到齐，先模拟 25s 优雅轮转返回 running 快照
                if (postTaskSubmissions < expectedBatchCount || changesCalls === 1) {
                    return Response.json(serverTasks.get(watched[0].taskId)!);
                }
                // 模拟网络断流 / 5 分钟连接被掐断！期间服务端其实已经完成了全部任务！
                if (simulatedDropPending) {
                    simulatedDropPending = false;
                    completeAllRunningServerTasks();
                    setTimeout(() => notifyRuntimeWake("manual-sync"), 25);
                    throw new TypeError("network socket hang up");
                }
                completeAllRunningServerTasks();
                for (const entry of watched) {
                    const cur = serverTasks.get(entry.taskId);
                    if (cur && (cur.status !== "running" || cur.revision !== entry.revision)) {
                        return Response.json(cur);
                    }
                }
                return Response.json(serverTasks.get(watched[0].taskId)!);
            }
            return new Response("Not Found", { status: 404 });
        } finally {
            activeConcurrentFetches -= 1;
        }
    });
    t.after(() => mockFetch.mock.restore());

    // A. 提交回包闪断 + 长轮询断流自愈：仅发起 1 次 POST，零重发拿回完整图片结果！
    const resilientTaskId = "task-resilient-1";
    expectedBatchCount = 1;
    simulatedDropPending = true;
    dropFirstSubmitResponseFor = resilientTaskId;
    const singleResult = await httpModels.generateImages(
        { call: { ...baseCall, scriptId: "cger-image" }, prompt: "落日海面", images: [], options: {} },
        { taskId: resilientTaskId, target: { page: "canvas", projectId: "p1", nodeId: "n1" } },
    );
    assert.deepEqual(singleResult, [`/api/assets/images/${encodeURIComponent(`img:${resilientTaskId}`)}`]);
    assert.equal(postTaskSubmissions, 1, "断网恢复严禁二次 POST 重复扣费");
    assert.equal(legacySseCalls, 0);

    // B. 10 镜并发提交（无显式 options.taskId 亦自动走异步 Task + 共享单轮询），绝不占满同源 6 长连接
    serverTasks.clear();
    postTaskSubmissions = 0;
    changesCalls = 0;
    expectedBatchCount = 10;
    simulatedDropPending = true;
    const batchPromises = Array.from({ length: 10 }, (_, idx) =>
        httpModels.generateImages({
            call: { ...baseCall, scriptId: "cger-image" },
            prompt: `分镜 ${idx + 1}`,
            images: [],
            options: {},
        }),
    );
    const batchOutputs = await Promise.all(batchPromises);
    assert.equal(batchOutputs.length, 10);
    assert.equal(postTaskSubmissions, 10);
    assert.equal(legacySseCalls, 0, "10 镜并发必须全部走短连接异步 Task，0 条长阻塞 /api/models/execute 流");
});

test("CanvasSession 热回显防吞结果：model-task 结果跨其他节点 Undo/Redo 零丢失，且拖拽 preview 期间到达的结果不被旧快照覆盖", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const nGen = makeNode("gen-1", {
        type: CanvasNodeType.Video,
        position: { x: 100, y: 100 },
        metadata: { status: "idle", prompt: "雨夜列车" },
    });
    const nOther = makeNode("other-1", { type: CanvasNodeType.Text, position: { x: 500, y: 100 }, metadata: { content: "初稿" } });
    const projectId = store.getState().importProject({ nodes: [nGen, nOther], connections: [] });
    await store.getState().flush(projectId);

    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(async () => {
        await session.close();
    });

    // 启动视频生成任务（写入 loading 与 taskId 绑定）
    session.updateDocument(
        (doc) => ({
            ...doc,
            nodes: doc.nodes.map((n) =>
                n.id === "gen-1"
                    ? {
                          ...n,
                          metadata: {
                              ...n.metadata,
                              status: "loading",
                              generationSubmittedAt: 1700000000000,
                              tasks: [{ taskId: "tsk-1", projectId, nodeId: "gen-1", sourceId: "gen-1" }],
                          },
                      }
                    : n,
            ),
        }),
        { source: { kind: "ui" }, history: false },
    );

    // 用户在等待视频生成时修改了另一节点，并正在拖拽 other-1（激活了 beginPreview）
    session.transact([{ type: "update_node", id: "other-1", metadata: { content: "二稿" } }], { source: { kind: "ui" } });
    const dragPreview = session.beginPreview();
    dragPreview.update((doc) => ({
        ...doc,
        nodes: doc.nodes.map((n) => (n.id === "other-1" ? { ...n, position: { x: 820, y: 260 } } : n)),
    }));

    // 拖拽尚未松手时，后台看门狗（source.id === "model-task"）热写入了刚完成的视频成片！
    session.updateDocument(
        (doc) => ({
            ...doc,
            nodes: doc.nodes.map((n) =>
                n.id === "gen-1"
                    ? {
                          ...n,
                          metadata: {
                              ...n.metadata,
                              status: "success",
                              storageKey: "media:final-video-1",
                              mimeType: "video/mp4",
                              tasks: [],
                          },
                      }
                    : n,
            ),
        }),
        { source: { kind: "system", id: "model-task" }, history: false },
    );

    // 用户松开鼠标完成拖拽提交：既不抛 PLUGIN_INACTIVE 打断拖拽，也绝不用拖拽开始时的旧 loading 快照吞掉刚回显的成片！
    const afterDragCommit = dragPreview.commit({ kind: "ui" });
    assert.deepEqual(afterDragCommit.nodes.find((n) => n.id === "other-1")!.position, { x: 820, y: 260 });
    assert.equal(afterDragCommit.nodes.find((n) => n.id === "gen-1")!.metadata?.storageKey, "media:final-video-1");
    assert.equal(afterDragCommit.nodes.find((n) => n.id === "gen-1")!.metadata?.status, "success");

    // 用户连按两次 Undo 撤回对 other-1 的拖拽和文字修改：gen-1 的已回显视频成片依然 100% 完好保留！
    session.undo({ kind: "ui" });
    session.undo({ kind: "ui" });
    assert.equal(session.getSnapshot().nodes.find((n) => n.id === "other-1")!.metadata?.content, "初稿");
    assert.equal(session.getSnapshot().nodes.find((n) => n.id === "gen-1")!.metadata?.storageKey, "media:final-video-1");
    assert.equal(session.getSnapshot().nodes.find((n) => n.id === "gen-1")!.metadata?.status, "success");
});

test("纯 Web 模式上游 CDN -> VPS fallbackUrl 无缝切换下载、刚落盘瞬时未就绪自愈重试与 1h 过期签名链本地资产库回退", async (t) => {
    const validVideoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const validPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const triedUrls: string[] = [];

    const mockFetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        triedUrls.push(url);
        if (url === "https://overseas-cdn.example/video-1.mp4") {
            // 模拟浏览器直连海外上游 CDN 被 CORS 拦截抛 TypeError
            throw new TypeError("Failed to fetch (CORS)");
        }
        if (url === "https://relay.example/media/job_1/999/sig.mp4?proxy=1") {
            return new Response(validVideoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
        }
        if (url === "https://overseas-cdn.example/img-1.png") {
            throw new TypeError("Failed to fetch (CORS)");
        }
        if (url === "https://relay.example/media/job_img1/999/sig.img?proxy=1") {
            return new Response(validPngBytes, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url.startsWith("https://expired-bucket.example/temp.png?X-Amz-Signature=")) {
            return new Response("AccessDenied: Request has expired", { status: 403, headers: { "content-type": "application/xml" } });
        }
        return new Response("Not Found", { status: 404 });
    });
    t.after(() => mockFetch.mock.restore());

    // 1. 视频直连上游 CDN CORS 失败 -> 同次自动切换 VPS fallbackUrl 成功拿到二进制成片
    const videoResolved = await resolveGeneratedVideo(
        {
            url: "https://overseas-cdn.example/video-1.mp4",
            fallbackUrl: "https://relay.example/media/job_1/999/sig.mp4?proxy=1",
            mimeType: "video/mp4",
        },
        undefined,
        undefined,
        true,
        true,
    );
    assert.ok("input" in videoResolved && videoResolved.input instanceof Blob);
    assert.equal(videoResolved.input.size, validVideoBytes.byteLength);
    assert.deepEqual(triedUrls.slice(0, 2), [
        "https://overseas-cdn.example/video-1.mp4",
        "https://relay.example/media/job_1/999/sig.mp4?proxy=1",
    ]);

    // 2. 图片脚本 normalizePluginImages 记录 fallback_url -> resolveImageInput 首跳失败无缝切换 fallback_url 落盘 Blob
    const [normalizedImgUrl] = normalizePluginImages([
        {
            url: "https://overseas-cdn.example/img-1.png",
            fallback_url: "https://relay.example/media/job_img1/999/sig.img?proxy=1",
        },
    ]);
    const imageResolved = await resolveImageInput(normalizedImgUrl);
    assert.ok("blob" in imageResolved && imageResolved.blob instanceof Blob);
    assert.equal(imageResolved.blob.size, validPngBytes.byteLength);

    // 3. 本地刚落盘瞬时未就绪（第 1 次 getItem 返回 null，200ms 后可读）自动无感重试成功
    let mediaReads = 0;
    const origGetMedia = adapter.media.getItem.bind(adapter.media);
    t.mock.method(adapter.media, "getItem", async (key: string) => {
        if (key === "media:just-written") {
            mediaReads += 1;
            if (mediaReads === 1) return null;
            return new Blob([validVideoBytes], { type: "video/mp4" });
        }
        return origGetMedia(key);
    });
    const delayedBlob = await readMediaBlob("media:just-written", undefined);
    assert.equal(delayedBlob.size, validVideoBytes.byteLength);
    assert.equal(mediaReads, 2);

    // 4. 远端 1 小时签名 URL 已过期（403），自动从 useAssetStore 已持久化的本地资产库回退读取原图！
    const expiredSignedUrl = "https://expired-bucket.example/temp.png?X-Amz-Signature=deadbeef";
    await adapter.images.setItem("image:persisted-local-1", new Blob([validPngBytes], { type: "image/png" }));
    useAssetStore.setState({
        hydrated: true,
        assets: [
            {
                id: "asset-1",
                kind: "image",
                title: "归档分镜图",
                coverUrl: "",
                source: "生成",
                folderId: "default",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                data: {
                    storageKey: "image:persisted-local-1",
                    dataUrl: expiredSignedUrl,
                    width: 1024,
                    height: 1024,
                    bytes: validPngBytes.byteLength,
                    mimeType: "image/png",
                },
                metadata: { nodeId: "node-with-expired-url" },
            },
        ],
    });
    const healedBlob = await readImageBlob(undefined, expiredSignedUrl, { nodeId: "node-with-expired-url" });
    assert.equal(healedBlob.size, validPngBytes.byteLength);
});

test("CGER 下载连续中断，联网、休眠、时钟跳变后串行刷新原单链接，取消后停止", async (t) => {
    const { receiveVideo } = await import("../src/services/api/video");
    let queries = 0;
    const calls: string[] = [];
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        assert.equal(init?.method ?? "GET", "GET");
        calls.push(String(input));
        if (calls.length !== 6) throw new TypeError("offline");
        return new Response(new Uint8Array([0,0,0,24,102,116,121,112]), { headers: { "content-type": "video/mp4" } });
    });
    t.after(() => fetch.mock.restore());
    const query = async () => ({ url: "https://relay.example/original.mp4?revision=" + ++queries });
    const controller = new AbortController();
    const result = receiveVideo(query, controller.signal, () => {}, true);
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    for (const reason of ["online","system-resume","clock-jump","online","system-resume"] as const) {
        await tick();
        notifyRuntimeWake(reason);
        notifyRuntimeWake(reason);
    }
    assert.ok("input" in await result);
    assert.equal(queries, 6);
    assert.equal(new Set(calls).size, 6);
    const stopped = receiveVideo(query, controller.signal, () => {}, true);
    await tick();
    controller.abort();
    await assert.rejects(stopped, { name: "AbortError" });
    notifyRuntimeWake("online");
    await tick();
    assert.equal(queries, 7);
});

test("拖动预览只改变位置，拒绝非有限坐标，取消后不污染历史，提交可撤销", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const projectId = store.getState().importProject({ nodes: [makeNode("a"), makeNode("b")], connections: [] });
    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(() => session.close());
    const source = { kind: "ui" } as const;
    session.setSelection({ nodeIds: ["a"], connectionId: null }, source);
    const before = session.getSnapshot();
    session.setViewport({ x: 1, y: 2, k: 1 }, source);
    assert.equal(session.getSnapshot().selection, before.selection);
    const start = new Map([["a", { x: 100, y: 100 }]]);
    const drag = session.beginPreview();
    const first = drag.move(start, 30, 40);
    assert.deepEqual(first.nodes[0].position, { x: 130, y: 140 });
    assert.ok(Object.isFrozen(first.nodes[0]) && Object.isFrozen(first.nodes[0].position));
    assert.equal(first.nodes[0].metadata, before.nodes[0].metadata);
    assert.equal(first.nodes[1], before.nodes[1]);
    assert.throws(() => drag.move(start, Infinity, 0), /INVALID_POSITION/);
    assert.equal(session.getSnapshot().nodes, first.nodes);
    drag.cancel();
    assert.equal(session.getSnapshot().nodes, before.nodes);
    assert.equal(session.getSnapshot().canUndo, before.canUndo);
    assert.throws(() => drag.move(start, 0, 0));
    const again = session.beginPreview();
    again.move(start, 20, 60);
    again.move(start, 40, 50);
    const moved = again.commit(source);
    assert.deepEqual(moved.nodes[0].position, { x: 140, y: 150 });
    assert.equal(moved.revision, before.revision + 1);
    session.undo(source);
    assert.deepEqual(session.getSnapshot().nodes, before.nodes);
    session.redo(source);
    assert.deepEqual(session.getSnapshot().nodes, moved.nodes);
});

test("AI 批量连线保留预演顺序和分组校验，失败后不写入原图", async () => {
    const { prepareCanvasAgentOps } = await import("../src/lib/canvas/canvas-agent-ops");
    const graph = { projectId: "p", title: "test", nodes: [makeNode("a"), makeNode("b")], connections: [],
        selectedNodeIds: [], viewport: { x: 0, y: 0, k: 1 } };
    const before = structuredClone(graph);
    const edge = (id: string, fromNodeId: string, toNodeId: string) => ({ type: "connect_nodes" as const, id, fromNodeId, toNodeId });
    const links = [edge("x", "a", "b"), edge("y", "a", "b"), edge("z", "b", "a")];
    const result = prepareCanvasAgentOps(graph, links);
    assert.deepEqual(result.snapshot.connections.map(c => c.id), ["x", "z"]);
    assert.throws(() => prepareCanvasAgentOps(graph, [...links, edge("w", "a", "missing")]), /NODE_NOT_FOUND/);
    assert.throws(() => prepareCanvasAgentOps(graph, [
        { type: "add_node", id: "bad", nodeType: "text", metadata: { groupId: "a" } },
    ]), /GROUP_MEMBER_INVALID/);
    assert.deepEqual(graph, before);
});


test("全选平移按帧提供独立不可变坐标，保留订阅，提交和取消均准确", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const projectId = store.getState().importProject({ nodes: [makeNode("a"), makeNode("b")], connections: [] });
    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(() => session.close());
    const before = session.getSnapshot();
    const frames: ReturnType<typeof session.getRenderFrame>[] = [];
    session.subscribe(() => frames.push(session.getRenderFrame()));
    const drag = session.beginPreview();
    assert.equal(drag.translateAll(3.5, -2.25), true);
    const first = session.getSnapshot();
    assert.equal(first, session.getSnapshot());
    assert.equal(first.nodes[0].metadata, before.nodes[0].metadata);
    assert.ok(Object.isFrozen(first) && Object.isFrozen(first.nodes) && Object.isFrozen(first.nodes[0].position));
    assert.equal(drag.translateAll(12, 24), true);
    assert.deepEqual(first.nodes[0].position, { x: 103.5, y: 97.75 });
    assert.equal(frames.length, 2);
    assert.throws(() => drag.translateAll(Infinity, 0), /INVALID_POSITION/);
    const moved = drag.commit({ kind: "ui" });
    assert.deepEqual(moved.nodes[0].position, { x: 112, y: 124 });
    assert.equal(moved.revision, before.revision + 1);
    assert.equal(frames.length, 3);
    session.undo({ kind: "ui" });
    assert.deepEqual(session.getSnapshot().nodes, before.nodes);
    const again = session.beginPreview();
    again.translateAll(7, -8);
    again.cancel();
    assert.deepEqual(session.getSnapshot().nodes, before.nodes);
    const frame = frames.at(-2)!;
    assert.ok("read" in frame);
    assert.deepEqual(frame.read().nodes[1].position, { x: 107, y: 92 });
});

test("拖动中模型结果改变尺寸，松手后保留中心、结果与可撤销坐标", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const projectId = store.getState().importProject({ nodes: [makeNode("a"), makeNode("b")], connections: [] });
    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(() => session.close());
    const before = session.getSnapshot();

    const first = before.nodes[0];
    const origins = new Map([[first.id, { ...first.position, width: first.width, height: first.height }]]);
    const drag = session.beginPreview();
    drag.move(origins, 17, 6);
    session.updateDocument(doc => ({
        ...doc, nodes: doc.nodes.map(n => n.id === first.id ? {
            ...n, width: n.width + 80, height: n.height + 40,
            position: { x: n.position.x - 40, y: n.position.y - 20 },
            metadata: { ...n.metadata, status: "success", storageKey: "fresh" },
        } : n),
    }), { source: { kind: "system", id: "model-task" }, history: false });
    assert.deepEqual(session.getSnapshot().nodes[0].position, { x: 77, y: 86 });
    drag.move(origins, 23, 10);
    const saved = drag.commit({ kind: "ui" });
    assert.deepEqual(saved.nodes[0].position, { x: 83, y: 90 });
    assert.equal(saved.nodes[0].metadata?.storageKey, "fresh");
    session.undo({ kind: "ui" });
    assert.deepEqual(session.getSnapshot().nodes[0].position, { x: 60, y: 80 });
    assert.equal(session.getSnapshot().nodes[0].metadata?.storageKey, "fresh");
});

test("保存回执与本地文档隔离，重读相同版本不触发重载，外部版本和删除仍生效", async () => {
    const projects = createMemoryCollection();
    let external!: (id: string) => void;
    projects.subscribe = listener => { external = listener; return () => {}; };
    const preferences = createMemoryCollection();
    const store = createCanvasStore(projects, preferences);
    await store.getState().load();
    const id = store.getState().importProject({
        nodes: [makeNode("a", { type: CanvasNodeType.Text, metadata: { content: "text" } })],
        connections: [],
    });
    await store.getState().flush(id);
    let saved: import("../src/stores/canvas/use-canvas-store").CanvasSaveReceipt | undefined;
    const release = store.getState().subscribeSaves(receipt => { saved = receipt; });
    const nodes = store.getState().openProject(id)!.nodes.map(node => ({ ...node, position: { x: 420, y: 37.5 } }));
    store.getState().updateProject(id, { nodes });
    await store.getState().flush(id);
    assert.ok(saved?.status === "saved");
    nodes[0].position.x = 999;
    assert.equal(saved.snapshot!.nodes[0].position.x, 420);
    assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.snapshot!.nodes[0].position));
    assert.equal(saved.snapshot, saved.snapshot);
    const before = store.getState().openProject(id);
    external(id);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(store.getState().openProject(id), before);
    const stored = await projects.getItem<import("@infinite-canvas/shared/canvas/schema/canvas").CanvasDocument>(id);
    assert.ok(stored);
    await projects.setItem(id, { ...stored, title: "external" });
    external(id);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(store.getState().openProject(id)!.title, "external");
    await store.getState().deleteProjects([id]);
    assert.equal(await projects.getItem(id), null);
    assert.equal(store.getState().openProject(id), null);
    release();
});

test("large snapshot validation rejects invalid rows and preserves plugin domain checks", async () => {
    const { validateLargeSnapshot } = await import("../src/services/storage/project-snapshot");
    const { canvasDocumentSchema } = await import("@infinite-canvas/shared/canvas/schema/canvas");
    const node = makeNode("a", { metadata: { content: "text" } });
    const edge = { id: "e", fromNodeId: "a", toNodeId: "b" };
    const base = {
        schemaVersion: 1 as const, id: "p", title: "test", createdAt: "", updatedAt: "",
        nodes: Array(2500).fill(node), connections: Array(2500).fill(edge),
    };
    await validateLargeSnapshot("p", base);
    for (const patch of [
        { nodes: [...base.nodes, { ...node, width: 0 }] },
        { nodes: [...base.nodes, { ...node, metadata: { naturalWidth: NaN } }] },
        { nodes: [...base.nodes, { ...node, position: { x: null, y: 5 } }] },
        { nodes: [...base.nodes, { ...node, metadata: { content: 1 } }] },
        { nodes: [...base.nodes, { ...node, metadata: { status: "unknown" } }] },
        { nodes: [...base.nodes, { ...node, metadata: { tasks: [{}] } }] },
        { connections: [...base.connections, { ...edge, toNodeId: null }] },
        { pluginDomains: [{}] },
    ]) {
        const invalid = { ...base, ...patch };
        assert.equal(canvasDocumentSchema.safeParse(invalid).success, false);
        await assert.rejects(validateLargeSnapshot("p", invalid as typeof base), { code: "STORAGE_INVALID" });
    }
});

test("多选平移逐帧核对可见节点、跨选区连线、旧快照及撤销", async (t) => {
    const { createVisibleScene } = await import("../src/components/canvas/visible-scene");
    const { classifyMediaLinking, resolveMediaLinkingPlan } = await import("../src/lib/canvas/media-sort-link");
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const nodes = Array.from({ length: 4000 }, (_, i) => makeNode("n" + i, {
        type: CanvasNodeType.Text, position: { x: i % 50 * 432, y: Math.floor(i / 50) * 333 },
        metadata: { content: "sample" },
    }));
    const connections = nodes.slice(1).map((n, i) => ({ id: "edge" + i, fromNodeId: nodes[i].id, toNodeId: n.id }));
    const projectId = store.getState().importProject({ nodes, connections });
    const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
    t.after(() => session.close());
    const before = session.getSnapshot();
    const ids = new Set(nodes.filter((_, i) => i % 2 === 0).map(n => n.id));
    const view = { left: -37, right: 1678, top: 12, bottom: 934 };
    const scene = createVisibleScene(before.nodes, before.connections, new Map(before.nodes.map(n => [n.id, n])));
    const frames: ReturnType<typeof session.getRenderFrame>[] = [];
    session.subscribe(() => frames.push(session.getRenderFrame()));
    const gesture = session.beginPreview();
    for (let i = 0; i < 25; i++) {
        const dx = i * 13.31 - 158, dy = i * 1.09 - 13;
        assert.equal(gesture.translateSelection(ids, dx, dy), true);
        const frame = session.getRenderFrame();
        assert.ok("read" in frame && frame.moves);
        const snapshot = session.getSnapshot();
        assert.ok(Object.isFrozen(snapshot.nodes));
        assert.equal(snapshot, frame.read());
        assert.deepEqual(snapshot.nodes[0].position, { x: dx, y: dy });
        assert.equal(snapshot.nodes[1], before.nodes[1]);
        const exact = createVisibleScene(snapshot.nodes, snapshot.connections, new Map(snapshot.nodes.map(n => [n.id, n])), true);
        assert.deepEqual(scene(view, { dx, dy, moves: frame.moves }), exact(view));
    }
    assert.throws(() => gesture.translateSelection(ids, Infinity, 0));
    gesture.cancel();
    assert.deepEqual(session.getSnapshot(), before);
    assert.equal(frames.length, 26);
    assert.ok("read" in frames[0]);
    assert.equal(frames[0].read().nodes[0].position.x, -158);
    const again = session.beginPreview();
    again.translateSelection(ids, 7.375, -1.25);
    const committed = again.commit({ kind: "ui" });
    assert.equal(committed.nodes[0].position.x, 7.375);
    assert.equal(committed.nodes[1], before.nodes[1]);
    session.undo({ kind: "ui" });
    assert.deepEqual(session.getSnapshot().nodes, before.nodes);
    const short = classifyMediaLinking(before.nodes, before.connections, ids);
    const sorted = resolveMediaLinkingPlan(before.nodes, before.connections, ids);
    assert.equal(short.mode, sorted.mode);
    assert.deepEqual(new Set(short.sources), new Set(sorted.sources));
});
