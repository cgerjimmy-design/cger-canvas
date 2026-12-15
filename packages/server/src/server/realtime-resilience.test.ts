import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import type { ModelTask } from "@infinite-canvas/shared/model-http";
import { CanvasSession } from "../canvas/session.js";
import { ModelTasks } from "../models/tasks.js";
import { FsStorage } from "../storage/fs-storage.js";
import { configureHttpServerTimeouts, createCanvasHttpApp, mountEventSockets } from "./http.js";

const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const MP4_MIN = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

function connectWs(url: string, origin: string): Promise<{ ws: WebSocket; messages: { type: string; data: unknown }[]; waitMessage: (predicate: (msg: { type: string; data: unknown }) => boolean, timeoutMs?: number) => Promise<{ type: string; data: unknown }> }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { Origin: origin } });
        const messages: { type: string; data: unknown }[] = [];
        const waiters = new Set<(msg: { type: string; data: unknown }) => void>();
        ws.on("message", (raw) => {
            const parsed = JSON.parse(raw.toString("utf8")) as { type: string; data: unknown };
            messages.push(parsed);
            for (const waiter of waiters) waiter(parsed);
        });
        const waitMessage = (predicate: (msg: { type: string; data: unknown }) => boolean, timeoutMs = 5_000) => {
            const existing = messages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise<{ type: string; data: unknown }>((res, rej) => {
                const timer = setTimeout(() => {
                    waiters.delete(check);
                    rej(new Error("Timed out waiting for WebSocket message"));
                }, timeoutMs);
                const check = (msg: { type: string; data: unknown }) => {
                    if (!predicate(msg)) return;
                    clearTimeout(timer);
                    waiters.delete(check);
                    res(msg);
                };
                waiters.add(check);
            });
        };
        ws.once("open", () => resolve({ ws, messages, waitMessage }));
        ws.once("error", reject);
    });
}

test("configureHttpServerTimeouts 关闭 Node 默认 5 分钟 requestTimeout 硬掐断，并保证 headersTimeout > keepAliveTimeout", () => {
    const raw = createServer();
    assert.equal(raw.requestTimeout, 300_000);
    configureHttpServerTimeouts(raw);
    assert.equal(raw.requestTimeout, 0);
    assert.equal(raw.timeout, 0);
    assert.equal(raw.keepAliveTimeout, 65_000);
    assert.equal(raw.headersTimeout, 70_000);
    assert.ok(raw.headersTimeout > raw.keepAliveTimeout);
});

test("WS /api/models/events 支持双向 ping/pong 心跳、断线期间任务完成后重连首帧 snapshot 秒级对账、以及 10 任务并发提交不堵连接池", async (t) => {
    const multirefVideo = builtinCallScripts.find((s) => s.id === "multiref-video")!;
    const openaiImage = builtinCallScripts.find((s) => s.id === "openai-image")!;
    let releaseOfflineVideo = false;
    let videoPostCount = 0;
    let upstreamOrigin = "";

    const upstream = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            videoPostCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: `vid-${videoPostCount}`, status: "queued" }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/videos/")) {
            if (!releaseOfflineVideo) {
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "processing" }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "completed", url: `${upstreamOrigin}/done.mp4` }));
            return;
        }
        if (req.method === "GET" && req.url === "/done.mp4") {
            res.writeHead(200, { "Content-Type": "video/mp4" }).end(MP4_MIN);
            return;
        }
        if (req.method === "POST" && req.url === "/v1/images/generations") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                data: [{ b64_json: PNG_1X1.toString("base64") }],
            }));
            return;
        }
        res.writeHead(404).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-round2-ws-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-r2",
        name: "Local",
        baseUrl: `${upstreamOrigin}/v1`,
        groups: [{
            id: "grp-r2",
            name: "默认",
            apiKey: "sk-r2",
            models: [
                { name: "ak-seedance2.5", capability: "video", scriptId: "multiref-video" },
                { name: "gpt-image-1", capability: "image", scriptId: "openai-image" },
            ],
        }],
    }], "test");

    const tasks = new ModelTasks(storage, { pollScale: 0.02 });
    const session = new CanvasSession();
    const http = configureHttpServerTimeouts(createServer());
    http.on("request", createCanvasHttpApp({ url: "" }, session, {
        storage,
        tasks,
        models: { longPollCycleMs: 80, sseHeartbeatMs: 40 },
    }));
    mountEventSockets(http, session, storage, tasks, { heartbeatMs: 60 });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");

    t.after(async () => {
        http.closeAllConnections();
        await new Promise<void>((resolve) => http.close(() => resolve()));
        await tasks.close();
        await storage.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    });

    const port = (http.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    // 1. 建立 WS /api/models/events，验证首帧 snapshot 与双向 ping/pong 心跳
    const conn1 = await connectWs(`${wsBase}/api/models/events?projectId=proj-1`, base);
    const initialSnap = await conn1.waitMessage((m) => m.type === "snapshot");
    assert.deepEqual((initialSnap.data as { tasks: ModelTask[] }).tasks, []);

    // 客户端主动发 ping，服务端应秒回 pong；同时服务端定时发出的 ping 也能收到
    conn1.ws.send(JSON.stringify({ type: "ping", data: { ts: 123456 } }));
    const pongMsg = await conn1.waitMessage((m) => m.type === "pong");
    assert.equal((pongMsg.data as { ts: number }).ts, 123456);
    await conn1.waitMessage((m) => m.type === "ping");

    // 2. 提交视频任务，验证 WS 实时收到 running 推送；随后模拟睡眠/断网关闭 WS，期间任务在后台完成
    const submitResp = await fetch(`${base}/api/models/task`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            taskId: "vid-offline-1",
            target: { page: "canvas", projectId: "proj-1", nodeId: "node-v1" },
            request: {
                action: "video",
                call: { groupId: "grp-r2", model: "ak-seedance2.5", scriptId: "multiref-video", script: multirefVideo.source, systemPrompt: "", reasoningEffort: "auto" },
                prompt: "断网重连测试",
                options: { seconds: "6", ratio: "16:9" },
            },
        }),
    });
    assert.equal(submitResp.status, 202);
    await conn1.waitMessage((m) => m.type === "task" && (m.data as ModelTask).taskId === "vid-offline-1");

    // 模拟休眠/切后台导致前端 WS 断开
    conn1.ws.close();
    await once(conn1.ws, "close");

    // 在前端离线期间让上游视频完成，等待后端落盘终态
    releaseOfflineVideo = true;
    for (let i = 0; i < 50; i++) {
        const list = await tasks.list({ taskIds: ["vid-offline-1"] });
        if (list[0]?.status === "completed") break;
        await delay(25);
    }

    // 3. 模拟唤醒重连 WS + 调用批量任务查询接口：无需关画布重开，首帧 snapshot 立即拿到 completed + 本地 media asset！
    const conn2 = await connectWs(`${wsBase}/api/models/events?projectId=proj-1`, base);
    const reconnectSnap = await conn2.waitMessage((m) => m.type === "snapshot");
    const recoveredTasks = (reconnectSnap.data as { tasks: ModelTask[] }).tasks;
    assert.equal(recoveredTasks.length, 1);
    assert.equal(recoveredTasks[0].taskId, "vid-offline-1");
    assert.equal(recoveredTasks[0].status, "completed");
    assert.deepEqual((recoveredTasks[0].result as { collection: string }).collection, "media");
    assert.equal(videoPostCount, 1, "断线重连对账绝不能重复提交新单！");

    // 4. 一次性并发提交 10 个分镜生图任务 + 并发保存数据，验证 202 异步提交 + 单 WS 推送不堵 6 连接上限
    const batchIds = Array.from({ length: 10 }, (_, idx) => `shot-img-${idx + 1}`);
    const submissions = await Promise.all([
        ...batchIds.map((taskId, idx) =>
            fetch(`${base}/api/models/task`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    taskId,
                    target: { page: "canvas", projectId: "proj-1", nodeId: `node-img-${idx + 1}` },
                    request: {
                        action: "image",
                        call: { groupId: "grp-r2", model: "gpt-image-1", scriptId: "openai-image", script: openaiImage.source, systemPrompt: "", reasoningEffort: "auto" },
                        prompt: `分镜 ${idx + 1}`,
                        options: { count: 1, size: "1024x1024", quality: "high", background: "transparent" },
                    },
                }),
            }),
        ),
        fetch(`${base}/api/storage/imageRecords/concurrent-save`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: { savedDuringBurst: true }, clientId: "client-r2" }),
        }),
    ]);
    assert.ok(submissions.slice(0, 10).every((r) => r.status === 202));
    assert.equal(submissions[10].status, 200);

    // 等待全部 10 个分镜通过同一条 WS 推送 completed
    for (const id of batchIds) {
        await conn2.waitMessage((m) => m.type === "task" && (m.data as ModelTask).taskId === id && (m.data as ModelTask).status === "completed");
    }

    // 校验 GET /api/models/tasks 与 POST /api/models/tasks/query 批量过滤准确
    const getBatch = await (await fetch(`${base}/api/models/tasks?projectId=proj-1&status=completed`)).json() as { tasks: ModelTask[]; serverTime: number };
    assert.equal(getBatch.tasks.length, 11);
    assert.ok(Number.isFinite(getBatch.serverTime));

    const postQuery = await (await fetch(`${base}/api/models/tasks/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskIds: ["shot-img-1", "shot-img-10", "non-existent"], projectId: "proj-1" }),
    })).json() as { tasks: ModelTask[] };
    assert.deepEqual(postQuery.tasks.map((item) => item.taskId).sort(), ["shot-img-1", "shot-img-10"]);

    conn2.ws.close();
    await once(conn2.ws, "close");
});

test("/api/models/task/changes 隔离单坏任务（MODEL_TASK_MISSING 不拖垮同批运行中任务）、25s 优雅轮转，且 SSE 流输出 : keepalive 心跳帧", async (t) => {
    const multirefVideo = builtinCallScripts.find((s) => s.id === "multiref-video")!;
    const openaiText = builtinCallScripts.find((s) => s.id === "cger-text")!;
    let upstreamOrigin = "";

    const upstream = createServer(async (req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "vid-hold", status: "queued" }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/videos/")) {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "processing" }));
            return;
        }
        if (req.method === "POST" && req.url === "/v1/chat/completions") {
            // 故意思考等待 110ms，触发至少 2 帧 SSE : keepalive 心跳
            await delay(110);
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                choices: [{ message: { content: "思考完成" } }],
            }));
            return;
        }
        res.writeHead(404).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-round2-changes-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-c",
        name: "Local",
        baseUrl: `${upstreamOrigin}/v1`,
        groups: [{
            id: "grp-c",
            name: "默认",
            apiKey: "sk-c",
            models: [
                { name: "ak-seedance2.5", capability: "video", scriptId: "multiref-video" },
                { name: "cger-llm", capability: "text", scriptId: "cger-text" },
            ],
        }],
    }], "test");

    const tasks = new ModelTasks(storage, { pollScale: 0.2 });
    const app = createCanvasHttpApp({ url: "" }, new CanvasSession(), {
        storage,
        tasks,
        models: { longPollCycleMs: 70, sseHeartbeatMs: 35 },
    });
    const server = configureHttpServerTimeouts(app.listen(0, "127.0.0.1"));
    await once(server, "listening");

    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await tasks.close();
        await storage.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const submitted = await (await fetch(`${base}/api/models/task`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            taskId: "healthy-task",
            target: { page: "canvas", projectId: "p1", nodeId: "n1" },
            request: {
                action: "video",
                call: { groupId: "grp-c", model: "ak-seedance2.5", scriptId: "multiref-video", script: multirefVideo.source, systemPrompt: "", reasoningEffort: "auto" },
                prompt: "测试",
                options: { seconds: "6", ratio: "16:9" },
            },
        }),
    })).json() as ModelTask;

    // 1. 混入一个不存在的残留 taskId，绝不能返回 503 拖垮整批，而是单独返回该缺失任务的 MODEL_TASK_MISSING 终态快照
    const mixedResp = await fetch(`${base}/api/models/task/changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([
            { taskId: "healthy-task", revision: submitted.revision },
            { taskId: "ghost-missing-id", revision: "rev-old", target: { page: "canvas", projectId: "p1", nodeId: "n-ghost" } },
        ]),
    });
    assert.equal(mixedResp.status, 200);
    const mixedTask = await mixedResp.json() as ModelTask;
    assert.equal(mixedTask.taskId, "ghost-missing-id");
    assert.equal(mixedTask.status, "failed");
    assert.equal(mixedTask.code, "MODEL_TASK_MISSING");

    // 2. 单独轮询仍在 running 的 healthy-task（先读最新 revision），到达 longPollCycleMs (70ms) 后优雅返回 200 当前快照，不断连报错
    const latest = await (await fetch(`${base}/api/models/task/healthy-task`)).json() as ModelTask;
    const cycleResp = await fetch(`${base}/api/models/task/changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ taskId: "healthy-task", revision: latest.revision }]),
    });
    assert.equal(cycleResp.status, 200);
    const cycled = await cycleResp.json() as ModelTask;
    assert.equal(cycled.taskId, "healthy-task");
    assert.equal(cycled.status, "running");

    // 3. 验证 /api/models/execute SSE 流包含 no-cache / X-Accel-Buffering: no 头及 : keepalive 心跳注释帧
    const sseResp = await fetch(`${base}/api/models/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            action: "text",
            call: { groupId: "grp-c", model: "cger-llm", scriptId: "cger-text", script: openaiText.source, systemPrompt: "", reasoningEffort: "auto" },
            messages: [{ role: "user", content: "你好" }],
        }),
    });
    assert.equal(sseResp.status, 200);
    assert.equal(sseResp.headers.get("x-accel-buffering"), "no");
    assert.match(sseResp.headers.get("cache-control") ?? "", /no-cache/);
    const rawSse = await sseResp.text();
    assert.match(rawSse, /: keepalive\n\n/);
    assert.match(rawSse, /"result":"思考完成"/);
});
