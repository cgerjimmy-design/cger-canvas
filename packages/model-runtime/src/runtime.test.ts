import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { builtinCallScripts } from "./call-scripts/builtin.js";
import { fetchChannelModels } from "./channels.js";
import { getModelErrorMessage } from "./error-message.js";
import { executeModel, toModelError } from "./execute.js";
import { isPublicMediaUrl, storagePaths } from "./object-storage.js";
import { videoPluginResult } from "./media.js";
import { getMediaFallbackUrl, normalizePluginImages, runScript, type ScriptHost } from "./script.js";

const dummyHost: ScriptHost = {
    mapUrl: (url) => url,
    toBlob: async () => new Blob(["x"], { type: "image/png" }),
    toDataUrl: async () => "data:image/png;base64,eA==",
    toPublicUrl: async (s) => String(s),
};

test("runScript 对上游返回 HTTP 200 HTML 网关报错页自动识别为 MODEL_BAD_GATEWAY，严防查单脚本误判为终态失败", async (t) => {
    const server = createServer((req, res) => {
        if (req.url === "/v1/html-200") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<html><body>502 Bad Gateway</body></html>");
            return;
        }
        if (req.url === "/v1/empty-200") {
            res.writeHead(200, { "Content-Type": "application/json" }).end("   ");
            return;
        }
        if (req.url === "/v1/status-524") {
            res.writeHead(524, { "Content-Type": "text/plain" }).end("Origin timeout");
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "queued" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const seedance = builtinCallScripts.find((s) => s.id === "seedance-video")!;

    // 1. JSON 接口收到 HTTP 200 HTML 页面 -> 抛出 MODEL_BAD_GATEWAY，绝不让脚本误走 return { status: "failed" }
    await assert.rejects(
        () => runScript({
            capability: "video",
            statusQuery: true,
            script: `async function main({ utils }) { return await utils.http.get("/html-200"); }`,
            config: { groupId: "g", model: "m", scriptId: "s", script: "", baseUrl, apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
        }, dummyHost),
        (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_BAD_GATEWAY",
    );

    // 2. JSON 接口收到空白响应 -> 抛出 MODEL_BAD_GATEWAY
    await assert.rejects(
        () => runScript({
            capability: "video",
            statusQuery: true,
            script: `async function main({ utils }) { return await utils.request({ method: "get", url: "/v1/empty-200" }); }`,
            config: { groupId: "g", model: "m", scriptId: "s", script: "", baseUrl: baseUrl.replace(/\/v1$/, ""), apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
        }, dummyHost),
        (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_BAD_GATEWAY",
    );

    // 3. statusQuery 遇到 Cloudflare 524 网关超时 -> 映射为 MODEL_TIMEOUT 供轮询退避续查
    await assert.rejects(
        () => runScript({
            capability: "video",
            statusQuery: true,
            script: `async function main({ utils }) { return await utils.request({ method: "get", url: "/v1/status-524" }); }`,
            config: { groupId: "g", model: "m", scriptId: "s", script: "", baseUrl: baseUrl.replace(/\/v1$/, ""), apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
        }, dummyHost),
        (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_TIMEOUT",
    );

    // 4. executeModel 对 Node 原生 AbortError 保持透传不篡改为 MODEL_FAILED
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        () => executeModel({
            action: "video-query",
            call: { scriptId: seedance.id, script: seedance.source },
            config: { groupId: "g", model: "m", scriptId: seedance.id, script: seedance.source, baseUrl, apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
            scripts: { scripts: [], removedBuiltinIds: [], pluginScripts: [] },
            taskId: "t-1",
            signal: controller.signal,
        }, dummyHost),
        (err: unknown) => err instanceof Error && (err.name === "AbortError" || (err as { code?: string }).code === "ABORT_ERR"),
    );
});

test("toModelError、getModelErrorMessage、isPublicMediaUrl、storagePaths 与 fetchChannelModels 安全边界校验", async (t) => {
    // 1. Node 原生 AbortError 不被包装为 ModelExecutionError
    const nodeAbort = Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
    assert.equal(toModelError(nodeAbort), nodeAbort);

    // 2. 错误消息脱敏：绝不泄露 API Key、Bearer Token 与本机路径
    const redacted = getModelErrorMessage({
        error: { message: "Auth failed for sk-secret1234567890abcdef at /Users/alice/project.json with Bearer my-jwt-token" },
    }, "sk-secret1234567890abcdef");
    assert.ok(redacted);
    assert.equal(redacted.includes("sk-secret1234567890abcdef"), false);
    assert.equal(redacted.includes("my-jwt-token"), false);
    assert.equal(redacted.includes("/Users/alice"), false);

    // 3. 公网媒体 URL 与对象存储路径防穿越校验
    assert.equal(isPublicMediaUrl("https://cdn.example.com/a.mp4"), true);
    assert.equal(isPublicMediaUrl("http://127.0.0.1:8080/a.mp4"), false);
    assert.equal(isPublicMediaUrl("http://169.254.169.254/a.mp4"), false);
    assert.equal(isPublicMediaUrl("http://192.168.1.2/a.mp4"), false);
    assert.throws(
        () => storagePaths({
            provider: "s3",
            endpoint: "https://s3.us-east-1.amazonaws.com",
            region: "us-east-1",
            bucket: "my-bucket",
            accessKeyId: "ak",
            secretAccessKey: "sk",
            prefix: "../escape",
            publicBaseUrl: "https://cdn.example.com",
            signedRead: false,
        }, "a.png"),
        /SCRIPT_STORAGE_PATH_INVALID/,
    );

    // 4. fetchChannelModels 收到 HTML 网页时给出清晰提示
    const server = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><html>Login</html>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await assert.rejects(
        () => fetchChannelModels(base, "sk-123", "openai", (u) => u),
        (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_LIST_FAILED" && /收到网页/.test(err.message),
    );

    // 5. 直链 + fallback_url 双保险提取校验（不改变原有返回类型契约）
    const vid = videoPluginResult({ url: "https://cdn.upstream.example/a.mp4", fallback_url: "https://relay.example/media/job_1/1/mac.mp4?proxy=1" });
    assert.equal(vid.url, "https://cdn.upstream.example/a.mp4");
    assert.equal(vid.fallbackUrl, "https://relay.example/media/job_1/1/mac.mp4?proxy=1");

    const imgs = normalizePluginImages([{ url: "https://cdn.upstream.example/a.png", fallback_url: "https://relay.example/media/job_2/1/mac.img?proxy=1" }]);
    assert.deepEqual(imgs, ["https://cdn.upstream.example/a.png"]);
    assert.equal(getMediaFallbackUrl("https://cdn.upstream.example/a.png"), "https://relay.example/media/job_2/1/mac.img?proxy=1");
});
