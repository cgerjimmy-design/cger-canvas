import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { ModelExecutionError, videoDownloadPending } from "@infinite-canvas/shared/model-http";
import { FsStorage } from "../storage/fs-storage.js";
import { sniffMediaMime } from "./execute.js";
import { computeVideoPollDelayMs, isRecoverableVideoQueryError, ModelTasks } from "./tasks.js";

// 构造带合法 ISO BMFF ftyp 头部的最小 MP4 字节样本（测试 octet-stream 魔数识别）
const MP4_SAMPLE = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // "ftyp"
    0x69, 0x73, 0x6f, 0x6d, // "isom"
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
]);

function findBuiltinScript(id: string) {
    const script = builtinCallScripts.find((item) => item.id === id);
    assert.ok(script, `缺少内置脚本 ${id}`);
    return script;
}

test("sniffMediaMime 准确识别图片/视频/音频魔数，修复对象存储返回 application/octet-stream 无法播放问题", () => {
    assert.equal(sniffMediaMime(MP4_SAMPLE, "application/octet-stream", "video"), "video/mp4");
    assert.equal(sniffMediaMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), "application/octet-stream", "image"), "image/png");
    assert.equal(sniffMediaMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]), "", "image"), "image/jpeg");
    assert.equal(sniffMediaMime(Buffer.from("RIFF\x00\x00\x00\x00WAVEfmt "), "binary/octet-stream", "audio"), "audio/wav");
    assert.equal(sniffMediaMime(Buffer.from("ID3\x04\x00\x00"), "application/octet-stream", "audio"), "audio/mpeg");
    assert.equal(sniffMediaMime(Buffer.from("OggS\x00\x02\x00\x00\x00\x00\x00\x00"), "application/octet-stream", "audio"), "audio/ogg");
    assert.equal(sniffMediaMime(Buffer.from("fLaC\x00\x00\x00\x22\x00\x00\x00\x00"), "application/octet-stream", "audio"), "audio/flac");
});

test("computeVideoPollDelayMs 与 isRecoverableVideoQueryError 覆盖全渠道瞬态容错与数十分钟长视频平滑退避", () => {
    for (const scriptId of ["cger-video", "hailuo-video", "kling-video", "seedance-video", "wan-video", "vidu-video"]) {
        for (const code of ["MODEL_NETWORK", "MODEL_TIMEOUT", "MODEL_BAD_GATEWAY", "MODEL_BUSY", "MODEL_LIMITED"] as const) {
            assert.equal(isRecoverableVideoQueryError(scriptId, new ModelExecutionError(code)), true);
        }
        assert.equal(isRecoverableVideoQueryError(scriptId, new ModelExecutionError("MODEL_TASK_FAILED")), false);
        assert.equal(isRecoverableVideoQueryError(scriptId, new ModelExecutionError("MODEL_AUTH")), false);
    }
    const now = performance.now();
    assert.ok(computeVideoPollDelayMs("kling-video", now, 30_000, 0) <= 2_500);
    assert.ok(computeVideoPollDelayMs("kling-video", now, 5 * 60_000, 0) >= 4_500);
    assert.ok(computeVideoPollDelayMs("kling-video", now, 15 * 60_000, 0) >= 7_500);
    assert.ok(computeVideoPollDelayMs("kling-video", now, 35 * 60_000, 0) >= 11_500);
    // 连续瞬态错误触发指数退避且上限受控
    const backoff3 = computeVideoPollDelayMs("cger-video", now, 10_000, 3);
    assert.ok(backoff3 >= 10_000 && backoff3 <= 11_000);
});

test("CGER 视频提交遇到网关 524 超时 + 回执 502 + 轮询 HTML 非 JSON 网关报错时：严格保持原单回执续查，POST 下单次数恒为 1", async (t) => {
    const cgerVideo = findBuiltinScript("cger-video");
    const submissionId = randomUUID();
    let postOrderCount = 0;
    let receiptQueryCount = 0;
    let downloads = 0;
    const pendingPost = Promise.withResolvers<void>();
    let restartKey = "";
    const seenIdempotencyKeys: string[] = [];
    let upstreamBase = "";

    const upstream = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            postOrderCount += 1;
            seenIdempotencyKeys.push(String(req.headers["idempotency-key"]));
            if (postOrderCount === 2) {
                restartKey = seenIdempotencyKeys.at(-1)!;
                pendingPost.resolve();
                return; // App closes after acceptance, before the first response.
            }
            // 模拟 Cloudflare 524 源站超时（上游其实已接单扣费，但响应丢失）
            res.writeHead(524, { "Content-Type": "text/html" }).end("<html>524 A Timeout Occurred</html>");
            return;
        }
        if (req.method === "GET" && req.url === "/v1/video-receipts") {
            receiptQueryCount += 1;
            seenIdempotencyKeys.push(String(req.headers["idempotency-key"]));
            if (receiptQueryCount === 1) {
                // 提交当刻立即查回执也遭遇 502 网关抖动 -> cger-video 保存 receipt:<submissionId> 进入后台轮询
                res.writeHead(502, { "Content-Type": "text/html" }).end("<html>502 Bad Gateway</html>");
                return;
            }
            if (receiptQueryCount >= 3 && receiptQueryCount <= 64) {
                res.writeHead(502).end("offline");
                return;
            }
            if (receiptQueryCount === 2) {
                // 轮询期间上游反代竟返回 HTTP 200 + HTML 维护页（验证非 JSON 响应绝不会误判为终态失败！）
                res.writeHead(200, { "Content-Type": "text/html" }).end("<!DOCTYPE html><html>Gateway Jitter</html>");
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                id: "job_0123456789abcdef0123456789abcdef",
                model: "bd-seedance2.5",
                status: "completed",
                url: `${upstreamBase}/cdn/result.bin`,
            }));
            return;
        }
        if (req.method === "GET" && req.url === "/cdn/result.bin") {
            if (++downloads <= 4) {
                res.writeHead(503).end("offline");
                return;
            }
            res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(MP4_SAMPLE);
            return;
        }
        res.writeHead(404).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-cger-order-safety-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-cger",
        name: "CGER",
        baseUrl: `${upstreamBase}/v1`,
        groups: [{
            id: "grp-cger",
            name: "默认",
            apiKey: "sk-cger-test-secret",
            models: [{ name: "bd-seedance2.5", capability: "video", scriptId: "cger-video" }],
        }],
    }], "test");

    let tasks = new ModelTasks(storage, { pollScale: 0.0001 });
    t.after(async () => {
        await tasks.close();
        await storage.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    });

    const request = {
        action: "video",
        call: {
            groupId: "grp-cger",
            model: "bd-seedance2.5",
            scriptId: "cger-video",
            script: cgerVideo.source,
            systemPrompt: "",
            reasoningEffort: "auto",
        },
        prompt: "海边落日慢镜头",
        options: {
            cgerSubmissionId: submissionId,
            seconds: "6",
            ratio: "16:9",
            resolution: "720p",
        },
    } as const;
    const submitted = await tasks.submit("task-cger-1", request);
    assert.equal(submitted.status, "running");

    // 等待轮询恢复并完成
    let current = submitted;
    while (current.status === "running") {
        current = await tasks.read("task-cger-1", current.revision, AbortSignal.timeout(15_000));
    }

    assert.equal(current.status, "completed");
    assert.equal(postOrderCount, 1, "严禁重复发送 POST 创建新订单！");
    assert.ok(receiptQueryCount >= 69);
    assert.equal(downloads, 5);
    assert.ok(seenIdempotencyKeys.every((key) => key === submissionId), "全程必须使用同一原单 Idempotency-Key");
    const asset = current.result as { collection: string; key: string; mimeType: string };
    assert.equal(asset.collection, "media");
    assert.equal(asset.mimeType, "video/mp4");

    const second = { ...request, options: { ...request.options, cgerSubmissionId: undefined } };
    const initial = await tasks.submit("task-cger-2", second);
    await pendingPost.promise;
    await tasks.close();
    assert.match(restartKey, /^[a-f0-9-]{36}$/);
    assert.notEqual(restartKey, submissionId);
    const start = seenIdempotencyKeys.length;
    tasks = new ModelTasks(storage, { pollScale: 0.001 });
    let resumed = initial;
    while (resumed.status === "running") resumed = await tasks.read("task-cger-2", resumed.revision, AbortSignal.timeout(5000));
    assert.equal(resumed.status, "completed");
    assert.deepEqual(seenIdempotencyKeys.slice(start), [restartKey]);
    assert.equal(postOrderCount, 2);
    assert.equal((await tasks.submit("task-cger-2", second)).status, "completed");
    assert.equal(postOrderCount, 2);
});

test("MiniMax (hailuo-video) 查单遭遇 HTML 网关页与 1002 限流码时不作废原单，且成片下载失败自动重试 3 次后转 paused 支持免重发续下", async (t) => {
    const hailuoVideo = findBuiltinScript("hailuo-video");
    let postCount = 0;
    let queryCount = 0;
    let downloadAttempts = 0;
    let allowDownload = false;
    let upstreamBase = "";

    const upstream = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/video_generation") {
            postCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                task_id: "mm-order-888",
                base_resp: { status_code: 0, status_msg: "success" },
            }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/query/video_generation")) {
            queryCount += 1;
            if (queryCount === 1) {
                res.writeHead(200, { "Content-Type": "text/html" }).end("<html>Nginx 502</html>");
                return;
            }
            if (queryCount === 2) {
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                    base_resp: { status_code: 1002, status_msg: "rate limit exceeded" },
                }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                status: "Success",
                file_id: "file-mm-888",
                base_resp: { status_code: 0 },
            }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/files/retrieve")) {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                file: { file_id: "file-mm-888", download_url: `${upstreamBase}/download/mm.mp4` },
                base_resp: { status_code: 0 },
            }));
            return;
        }
        if (req.method === "GET" && req.url === "/download/mm.mp4") {
            downloadAttempts += 1;
            if (!allowDownload) {
                res.writeHead(502, { "Content-Type": "text/plain" }).end("CDN temporary error");
                return;
            }
            res.writeHead(200, { "Content-Type": "video/mp4" }).end(MP4_SAMPLE);
            return;
        }
        res.writeHead(404).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-minimax-order-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-mm",
        name: "MiniMax",
        baseUrl: `${upstreamBase}/v1`,
        groups: [{
            id: "grp-mm",
            name: "默认",
            apiKey: "mm-secret-key",
            models: [{ name: "MiniMax-Hailuo-02", capability: "video", scriptId: "hailuo-video" }],
        }],
    }], "test");

    const tasks = new ModelTasks(storage, { pollScale: 0.02 });
    t.after(async () => {
        await tasks.close();
        await storage.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    });

    let current = await tasks.submit("task-mm-1", {
        action: "video",
        call: {
            groupId: "grp-mm",
            model: "MiniMax-Hailuo-02",
            scriptId: "hailuo-video",
            script: hailuoVideo.source,
            systemPrompt: "",
            reasoningEffort: "auto",
        },
        prompt: "星辰大海",
        options: { seconds: "6", resolution: "768p" },
    });

    while (current.status === "running") {
        current = await tasks.read("task-mm-1", current.revision, AbortSignal.timeout(25_000));
    }

    // CDN 连续失败 3 次后转入 paused，保留原单提示用户点击继续下载
    assert.equal(current.status, "paused");
    assert.equal(current.code, "MODEL_TASK_PAUSED");
    assert.equal(current.message, videoDownloadPending);
    assert.equal(postCount, 1);
    assert.equal(downloadAttempts, 3);

    // CDN 恢复后点击 resume 续查原单下载成片，绝不重发 POST
    allowDownload = true;
    await tasks.resume("task-mm-1");
    current = await tasks.read("task-mm-1", undefined, AbortSignal.timeout(10_000));
    while (current.status === "running") {
        current = await tasks.read("task-mm-1", current.revision, AbortSignal.timeout(10_000));
    }
    assert.equal(current.status, "completed");
    assert.equal(postCount, 1, "恢复下载绝不能重新下单扣费！");
});

test("服务重启恢复续查与任务取消：有远端单号自动续查（0 重提），无单号标记 interrupted（0 重提），cancel 彻底清理运行态与暂停态", async (t) => {
    const multirefVideo = findBuiltinScript("multiref-video");
    let postCount = 0;
    let allowComplete = false;
    let upstreamBase = "";
    const firstPollArrived = Promise.withResolvers<void>();

    const upstream = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            postCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: `remote-${postCount}`, status: "queued" }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/videos/")) {
            firstPollArrived.resolve();
            if (!allowComplete) {
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "processing" }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "completed", url: `${upstreamBase}/ok.mp4` }));
            return;
        }
        if (req.method === "GET" && req.url === "/ok.mp4") {
            res.writeHead(200, { "Content-Type": "video/mp4" }).end(MP4_SAMPLE);
            return;
        }
        res.writeHead(404).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-task-restart-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-1",
        name: "Multiref",
        baseUrl: `${upstreamBase}/v1`,
        groups: [{
            id: "grp-1",
            name: "默认",
            apiKey: "key-1",
            models: [{ name: "ak-seedance2.5", capability: "video", scriptId: "multiref-video" }],
        }],
    }], "test");

    // 预埋一条无远端单号的崩溃前 running 记录（模拟刚点提交还未收到单号就断电）
    await storage.save("task", "task-no-remote", {
        fingerprint: "fp-0",
        snapshot: {
            taskId: "task-no-remote",
            action: "video",
            status: "running",
            revision: "rev-0",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            model: "ak-seedance2.5",
        },
    }, "models");

    let tasks = new ModelTasks(storage, { pollScale: 0.02 });
    await tasks.ready;

    // 1. 无远端单号的在途记录必须标记为 interrupted，绝不自动重提
    const interrupted = await tasks.read("task-no-remote", undefined, AbortSignal.timeout(5_000));
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.code, "MODEL_TASK_INTERRUPTED");
    assert.equal(postCount, 0);

    // 2. 正常提交一笔视频任务，等待进入轮询后关闭 ModelTasks 模拟服务重启
    await tasks.submit("task-restart-ok", {
        action: "video",
        call: {
            groupId: "grp-1",
            model: "ak-seedance2.5",
            scriptId: "multiref-video",
            script: multirefVideo.source,
            systemPrompt: "",
            reasoningEffort: "auto",
        },
        prompt: "重启续查测试",
        options: { seconds: "6", ratio: "16:9" },
    });
    await firstPollArrived.promise;
    assert.equal(postCount, 1);

    await tasks.close();

    // 重启后打开新的 ModelTasks，允许上游完成，验证 0 次新 POST 即可续查完成
    allowComplete = true;
    tasks = new ModelTasks(storage, { pollScale: 0.02 });
    await tasks.ready;
    let restored = await tasks.read("task-restart-ok", undefined, AbortSignal.timeout(10_000));
    while (restored.status === "running") {
        restored = await tasks.read("task-restart-ok", restored.revision, AbortSignal.timeout(10_000));
    }
    assert.equal(restored.status, "completed");
    assert.equal(postCount, 1, "服务重启续查绝不能重发 POST！");

    // 3. 测试运行中任务 cancel 立即中止定时器与 AbortController
    allowComplete = false;
    await tasks.submit("task-cancel-me", {
        action: "video",
        call: {
            groupId: "grp-1",
            model: "ak-seedance2.5",
            scriptId: "multiref-video",
            script: multirefVideo.source,
            systemPrompt: "",
            reasoningEffort: "auto",
        },
        prompt: "取消清理测试",
        options: { seconds: "6", ratio: "16:9" },
    });
    await tasks.cancel("task-cancel-me");
    const cancelled = await tasks.read("task-cancel-me", undefined, AbortSignal.timeout(5_000));
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.code, "MODEL_TASK_CANCELLED");

    await tasks.close();
    await storage.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
});

test("CGER 上游 CDN 直链优先满速下载（0 字节经过 VPS），海外 CDN 不可达时同次下载无缝切换 fallback_url 兜底（覆盖视频与异步图片回执找回）", async (t) => {
    const cgerVideo = findBuiltinScript("cger-video");
    const cgerImage = findBuiltinScript("cger-image");
    const PNG_1X1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
    );

    let cdnHealthyHits = 0;
    let cdnBlockedHits = 0;
    let vpsFallbackHits = 0;
    let imagePostHits = 0;
    let imageReceiptHits = 0;
    let cdnBase = "";
    let relayBase = "";

    const cdnServer = createServer((req, res) => {
        if (req.url === "/fast-cdn.mp4") {
            cdnHealthyHits += 1;
            res.writeHead(200, { "Content-Type": "video/mp4" }).end(MP4_SAMPLE);
            return;
        }
        if (req.url === "/blocked-overseas.mp4" || req.url === "/blocked-overseas.png") {
            cdnBlockedHits += 1;
            // 模拟海外 CDN 连接重置或网关拒绝
            req.socket.destroy();
            return;
        }
        res.writeHead(404).end();
    });
    cdnServer.listen(0, "127.0.0.1");
    await once(cdnServer, "listening");
    cdnBase = `http://127.0.0.1:${(cdnServer.address() as { port: number }).port}`;

    const relayServer = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "job_00000000000000000000000000000001" }));
            return;
        }
        if (req.method === "GET" && req.url === "/v1/videos/job_00000000000000000000000000000001") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                id: "job_00000000000000000000000000000001",
                model: "bd-seedance2.5",
                status: "completed",
                url: `${cdnBase}/fast-cdn.mp4`,
                fallback_url: `${relayBase}/media/job_1/exp/mac.mp4?proxy=1`,
            }));
            return;
        }
        if (req.method === "GET" && req.url === "/v1/videos/job_00000000000000000000000000000002") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                id: "job_00000000000000000000000000000002",
                model: "bd-seedance2.5",
                status: "completed",
                url: `${cdnBase}/blocked-overseas.mp4`,
                fallback_url: `${relayBase}/media/job_2/exp/mac.mp4?proxy=1`,
            }));
            return;
        }
        if (req.method === "POST" && req.url === "/v1/images/generations") {
            imagePostHits += 1;
            // 模拟生图提交响应在公网闪断（524），由 /v1/image-receipts 幂等找回原单
            res.writeHead(524, { "Content-Type": "text/html" }).end("<html>524</html>");
            return;
        }
        if (req.method === "GET" && req.url === "/v1/image-receipts") {
            imageReceiptHits += 1;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                id: "job_00000000000000000000000000000003",
                model: "dg-nano-banana-2.1-4k",
                status: "queued",
                poll_after: 0.01,
            }));
            return;
        }
        if (req.method === "GET" && req.url === "/v1/images/job_00000000000000000000000000000003") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
                id: "job_00000000000000000000000000000003",
                status: "completed",
                url: `${cdnBase}/blocked-overseas.png`,
                fallback_url: `${relayBase}/media/job_3/exp/mac.img?proxy=1`,
                data: [{ url: `${cdnBase}/blocked-overseas.png` }],
            }));
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/media/job_2/") && req.url.includes("proxy=1")) {
            vpsFallbackHits += 1;
            res.writeHead(200, { "Content-Type": "video/mp4" }).end(MP4_SAMPLE);
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/media/job_3/") && req.url.includes("proxy=1")) {
            vpsFallbackHits += 1;
            res.writeHead(200, { "Content-Type": "image/png" }).end(PNG_1X1);
            return;
        }
        if (req.method === "GET" && req.url?.startsWith("/media/job_1/")) {
            vpsFallbackHits += 1;
            res.writeHead(500).end("Should never hit VPS when CDN is healthy");
            return;
        }
        res.writeHead(404).end();
    });
    relayServer.listen(0, "127.0.0.1");
    await once(relayServer, "listening");
    relayBase = `http://127.0.0.1:${(relayServer.address() as { port: number }).port}`;

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-cdn-fallback-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    await storage.save("privateChannels", "channels", [{
        id: "ch-cdn",
        name: "CGER",
        baseUrl: `${relayBase}/v1`,
        groups: [{
            id: "grp-cdn",
            name: "默认",
            apiKey: "sk-cger",
            models: [
                { name: "bd-seedance2.5", capability: "video", scriptId: "cger-video" },
                { name: "dg-nano-banana-2.1-4k", capability: "image", scriptId: "cger-image" },
            ],
        }],
    }], "test");

    const tasks = new ModelTasks(storage, { pollScale: 0.02 });
    t.after(async () => {
        await tasks.close();
        await storage.close();
        for (const s of [cdnServer, relayServer]) {
            s.closeAllConnections();
            await new Promise<void>((resolve) => s.close(() => resolve()));
        }
        await rm(dir, { recursive: true, force: true });
    });

    // 场景 1：上游 CDN 正常可达 -> 直接走 CDN 满速落盘，VPS 代理命中为 0！
    let t1 = await tasks.submit("cdn-direct-1", {
        action: "video",
        call: { groupId: "grp-cdn", model: "bd-seedance2.5", scriptId: "cger-video", script: cgerVideo.source, systemPrompt: "", reasoningEffort: "auto" },
        prompt: "直连 CDN",
        options: { seconds: "6", ratio: "16:9", resolution: "720p" },
    });
    while (t1.status === "running") t1 = await tasks.read("cdn-direct-1", t1.revision, AbortSignal.timeout(10_000));
    assert.equal(t1.status, "completed");
    assert.equal(cdnHealthyHits, 1);
    assert.equal(vpsFallbackHits, 0, "CDN 可达时必须 0 字节经过雨云 VPS！");

    // 场景 2：海外 CDN 连接被重置 -> 同一次下载自动切换 fallback_url 完成视频落盘，零暂停零重查！
    const relayPostOverride = relayServer.listeners("request")[0] as (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void;
    relayServer.removeAllListeners("request");
    relayServer.on("request", (req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "job_00000000000000000000000000000002" }));
            return;
        }
        relayPostOverride(req, res);
    });
    let t2 = await tasks.submit("cdn-fallback-video", {
        action: "video",
        call: { groupId: "grp-cdn", model: "bd-seedance2.5", scriptId: "cger-video", script: cgerVideo.source, systemPrompt: "", reasoningEffort: "auto" },
        prompt: "海外 CDN 兜底",
        options: { seconds: "6", ratio: "16:9", resolution: "720p" },
    });
    while (t2.status === "running") t2 = await tasks.read("cdn-fallback-video", t2.revision, AbortSignal.timeout(10_000));
    assert.equal(t2.status, "completed");
    assert.equal(cdnBlockedHits, 1);
    assert.equal(vpsFallbackHits, 1);

    // 场景 3：CGER 异步图片 POST 闪断 -> /image-receipts 原单找回（POST 仅 1 次）-> 海外图床断连 -> 无缝切 fallback_url 成功落盘！
    let t3 = await tasks.submit("cdn-fallback-image", {
        action: "image",
        call: { groupId: "grp-cdn", model: "dg-nano-banana-2.1-4k", scriptId: "cger-image", script: cgerImage.source, systemPrompt: "", reasoningEffort: "auto" },
        prompt: "异步图片回执与 CDN 兜底",
        options: { count: 1, ratio: "1:1", resolution: "4K" },
    });
    while (t3.status === "running") t3 = await tasks.read("cdn-fallback-image", t3.revision, AbortSignal.timeout(10_000));
    assert.equal(t3.status, "completed");
    assert.equal(imagePostHits, 1, "生图回执找回严禁重复 POST 扣费！");
    assert.equal(imageReceiptHits, 1);
    assert.equal(cdnBlockedHits, 2);
    assert.equal(vpsFallbackHits, 2);
});
