import type { Express, Response } from "express";
import type { WebSocket } from "ws";
import { z } from "zod";
import { createParser } from "eventsource-parser";
import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";
import { buildModelApiUrl } from "@infinite-canvas/model-runtime/script";
import { channelsSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { taskSubmissionSchema, localModelRequestSchema, modelErrorMessages, ModelExecutionError, type ModelTask } from "@infinite-canvas/shared/model-http";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import type { ModelCallUpstream } from "@infinite-canvas/shared/model-calls";
import { findChannelGroup, publicChannels, saveChannels } from "../models/channels.js";
import { executeModel } from "../models/execute.js";
import type { FsStorage } from "../storage/fs-storage.js";
import { matchesTaskProject, ModelTasks, modelErrorInfo } from "../models/tasks.js";

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { requestSignal } from "./request-signal.js";

function sanitizeDiagnosticLine(line: string) {
    return line
        .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
        .replace(/\b(?:sk-|AIza|AKIA|eyJ)[A-Za-z0-9._-]+/g, "[REDACTED]")
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|Signature|q-signature)=)[^&\s]+/gi, "$1[REDACTED]")
        .replace(/[\r\n]+/g, " ")
        .slice(0, 1000);
}

/** 模型失败的完整诊断只写私有日志（自动脱敏密钥与签名参数）；页面只收到错误码与模型服务返回的错误说明。 */
async function logModelFailure(storage: FsStorage, line: string) {
    try {
        const privateDir = path.join(storage.directory, "private");
        await mkdir(privateDir, { recursive: true, mode: 0o700 });
        await appendFile(path.join(privateDir, "model-diagnostics.log"), `${new Date().toISOString()} ${sanitizeDiagnosticLine(line)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch { /* 诊断日志失败不影响请求 */ }
}

const LONG_POLL_CYCLE_MS = 25_000;
const SSE_HEARTBEAT_MS = 15_000;
const taskStatusSchema = z.enum(["running", "completed", "failed", "interrupted", "cancelled", "paused"]);
const batchTaskQuerySchema = z.object({
    taskIds: z.array(z.string().min(1)).max(500).optional(),
    projectId: z.string().min(1).optional(),
    status: z.array(taskStatusSchema).optional(),
}).strict();

function openSseStream(res: Response, signal: AbortSignal, heartbeatMs = SSE_HEARTBEAT_MS) {
    res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.socket?.setNoDelay(true);
    res.socket?.setKeepAlive(true, 15_000);
    const timer = setInterval(() => {
        if (!signal.aborted && !res.writableEnded && !res.destroyed) {
            res.write(": keepalive\n\n");
        }
    }, heartbeatMs);
    timer.unref?.();
    return () => clearInterval(timer);
}

/** 连接建立瞬间先订阅再拉快照推流，确保重连期间任何任务完成事件零丢失。 */
export function watchModelTasks(socket: WebSocket, tasks: ModelTasks, projectId?: string) {
    let initialized = false;
    const buffered: ModelTask[] = [];
    const send = (payload: unknown) => {
        if (socket.readyState === socket.OPEN) {
            try { socket.send(JSON.stringify(payload)); } catch { /* ignore */ }
        }
    };
    const unsubscribe = tasks.subscribe((task) => {
        if (!matchesTaskProject(task, projectId)) return;
        if (!initialized) {
            buffered.push(task);
            return;
        }
        send({ type: "task", data: task });
    });
    socket.on("close", unsubscribe);
    socket.on("error", unsubscribe);

    void tasks.list({ projectId }).then((initial) => {
        if (socket.readyState !== socket.OPEN) return;
        const revisions = new Map(initial.map((item) => [item.taskId, item.revision]));
        send({ type: "snapshot", data: { tasks: initial, serverTime: Date.now() } });
        initialized = true;
        for (const item of buffered.splice(0)) {
            if (revisions.get(item.taskId) === item.revision) continue;
            revisions.set(item.taskId, item.revision);
            send({ type: "task", data: item });
        }
    }).catch(() => {
        unsubscribe();
        try { socket.close(1011); } catch { /* ignore */ }
    });
}

export type MountModelsOptions = {
    longPollCycleMs?: number;
    sseHeartbeatMs?: number;
};

export function mountModels(app: Express, storage: FsStorage, tasks: ModelTasks, options?: MountModelsOptions) {
    const longPollCycleMs = options?.longPollCycleMs ?? LONG_POLL_CYCLE_MS;
    const sseHeartbeatMs = options?.sseHeartbeatMs ?? SSE_HEARTBEAT_MS;
    app.get("/api/models/tasks", async (req, res) => {
        const idsParam = typeof req.query.ids === "string" && req.query.ids.trim()
            ? req.query.ids.split(",").map((id) => id.trim()).filter(Boolean)
            : undefined;
        const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() ? req.query.projectId.trim() : undefined;
        const statusRaw = typeof req.query.status === "string" && req.query.status.trim()
            ? req.query.status.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined;
        let statuses: ModelTask["status"][] | undefined;
        if (statusRaw) {
            const parsed = z.array(taskStatusSchema).safeParse(statusRaw);
            if (!parsed.success) return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
            statuses = parsed.data;
        }
        res.json({ tasks: await tasks.list({ taskIds: idsParam, projectId, statuses }), serverTime: Date.now() });
    });
    app.post("/api/models/tasks/query", async (req, res) => {
        const input = batchTaskQuerySchema.safeParse(req.body ?? {});
        if (!input.success) return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
        res.json({
            tasks: await tasks.list({ taskIds: input.data.taskIds, projectId: input.data.projectId, statuses: input.data.status }),
            serverTime: Date.now(),
        });
    });
    app.post("/api/models/task", async (req, res) => {
        const input = taskSubmissionSchema.safeParse(req.body);
        if (!input.success) return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
        try { res.status(202).json(await tasks.submit(input.data.taskId, input.data.request, input.data.target)); }
        catch (error) {
            const info = modelErrorInfo(error);
            res.status(info.code === "MODEL_TASK_CONFLICT" ? 409 : 400).json({ error: info });
        }
    });
    app.post("/api/models/task/changes", async (req, res) => {
        const input = z.array(z.object({
            taskId: z.string(),
            revision: z.string(),
            target: taskSubmissionSchema.shape.target,
        })).nonempty().safeParse(req.body);
        if (!input.success) return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
        const controller = new AbortController();
        const signal = AbortSignal.any([requestSignal(res), controller.signal]);
        try {
            // 最多挂起 25 秒即优雅返回当前快照供客户端刷新轮询；单个缺失任务单独返回 MODEL_TASK_MISSING 快照，绝不拖垮同批其余在途任务
            const changed = await Promise.race(input.data.map(async ({ taskId, revision, target }, index): Promise<ModelTask> => {
                try {
                    return await tasks.read(taskId, revision, signal, index === 0 ? longPollCycleMs : undefined);
                } catch (error) {
                    if (!signal.aborted && error instanceof ModelExecutionError && error.code === "MODEL_TASK_MISSING") {
                        const now = Date.now();
                        return {
                            taskId,
                            action: "video",
                            status: "failed",
                            code: "MODEL_TASK_MISSING",
                            message: modelErrorMessages.MODEL_TASK_MISSING,
                            revision: `${revision}:missing`,
                            createdAt: now,
                            updatedAt: now,
                            model: "",
                            ...(target ? { target } : {}),
                        };
                    }
                    throw error;
                }
            }));
            res.json(changed);
        } catch (error) {
            if (!signal.aborted) res.status(503).json({ error: modelErrorInfo(error) });
        } finally {
            controller.abort();
        }
    });
    app.get("/api/models/task/:taskId", async (req, res) => {
        const signal = requestSignal(res);
        const after = typeof req.query.after === "string" ? req.query.after : undefined;
        try { res.json(await tasks.read(req.params.taskId, after, signal, after !== undefined ? longPollCycleMs : undefined)); }
        catch (error) {
            if (signal.aborted) return;
            const info = modelErrorInfo(error);
            res.status(info.code === "MODEL_TASK_MISSING" ? 404 : 503).json({ error: info });
        }
    });
    app.post("/api/models/task/:taskId/resume", async (req, res) => {
        try { await tasks.resume(req.params.taskId); res.sendStatus(204); }
        catch (error) { res.status(400).json({ error: modelErrorInfo(error) }); }
    });
    app.post("/api/models/task/:taskId/cancel", async (req, res) => {
        await tasks.cancel(req.params.taskId);
        res.sendStatus(204);
    });
    app.get("/api/channels", async (req, res) => {
        const saved = await storage.read<ModelChannel[]>("privateChannels", "channels");
        res.json(saved?.value ? { channels: publicChannels(saved.value) } : null);
    });
    app.put("/api/channels", async (req, res) => {
        const input = z.object({ channels: channelsSchema, clientId: z.string() }).safeParse(req.body);
        if (!input.success) throw new StorageError("STORAGE_INVALID");
        res.json(await saveChannels(storage, input.data.channels, input.data.clientId));
    });
    app.post("/api/channels/models", async (req, res) => {
        const input = z.object({ groupId: z.string(), format: z.enum(["openai", "gemini"]) }).safeParse(req.body);
        if (!input.success) return void res.sendStatus(400);
        const signal = requestSignal(res);
        try {
            const { channel, group } = await findChannelGroup(storage, input.data.groupId);
            res.json(await fetchChannelModels(channel.baseUrl, group.apiKey, input.data.format, (url) => url, signal));
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ModelExecutionError) return void res.status(502).json({ error: { code: error.code } });
            if (error instanceof Error && error.message === "MODEL_CONFIG_MISSING") return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
            throw error instanceof StorageError ? error : new StorageError("STORAGE_UNAVAILABLE");
        }
    });
    app.post("/api/models/execute", async (req, res) => {
        const input = localModelRequestSchema.safeParse(req.body);
        if (!input.success || input.data.action === "video" || input.data.action === "video-query") return void res.status(400).json({ error: { code: "MODEL_CONFIG_MISSING" } });
        const signal = requestSignal(res);
        const stopHeartbeat = openSseStream(res, signal, sseHeartbeatMs);
        const send = (event: unknown) => { if (!signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };
        const upstream: ModelCallUpstream[] = [];
        const sendUpstream = () => { if (upstream.length) send({ type: "upstream", upstream }); };
        try {
            const result = await executeModel(storage, input.data, signal, (text) => send({ type: "text", text }), { onUpstream: (entry) => upstream.push(entry) });
            sendUpstream();
            send({ type: "result", result });
        } catch (error) {
            if (!signal.aborted) {
                sendUpstream();
                const detail = sanitizeDiagnosticLine(error instanceof Error ? error.message : String(error));
                console.error("[models] execute failed", input.data.action, input.data.call.model, detail);
                await logModelFailure(storage, `${input.data.action} ${input.data.call.model} ${detail}`);
                send({ type: "error", ...modelErrorInfo(error) });
            }
        } finally {
            stopHeartbeat();
            res.end();
        }
    });
    app.post("/api/models/agent", async (req, res) => {
        const input = z.object({ groupId: z.string(), model: z.string(), protocol: z.enum(["responses", "chat-completions", "anthropic", "gemini"]), protocolHeaders: z.object({ "anthropic-version": z.string().optional(), "anthropic-beta": z.string().optional(), "openai-beta": z.string().optional() }), stream: z.boolean(), body: z.record(z.unknown()) }).safeParse(req.body);
        if (!input.success) return void res.sendStatus(400);
        const signal = requestSignal(res);
        const { groupId, model, protocol, stream, body } = input.data;
        const failure = { error: { type: "api_error", code: "MODEL_FAILED", message: modelErrorMessages.MODEL_FAILED } };
        try {
            const { channel, group } = await findChannelGroup(storage, groupId);
            if (!group.apiKey || !group.models.some((item) => item.name === model && item.capability === "text")) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            const base = channel.baseUrl.replace(/\/+$/, "");
            const googleRoot = /\/v1(?:beta)?$/.test(base) ? base : `${base}/v1beta`;
            const url = protocol === "gemini" ? `${googleRoot}/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}` : buildModelApiUrl(base, protocol === "responses" ? "/responses" : protocol === "anthropic" ? "/messages" : "/chat/completions");
            const headers: Record<string, string> = protocol === "gemini" ? { "x-goog-api-key": group.apiKey } : protocol === "anthropic" ? { "x-api-key": group.apiKey, "anthropic-version": "2023-06-01" } : { Authorization: `Bearer ${group.apiKey}` };
            headers["content-type"] = "application/json";
            for (const [name, value] of Object.entries(input.data.protocolHeaders)) {
                if (value !== undefined) headers[name] = value;
            }
            const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(protocol === "gemini" ? body : { ...body, model }), signal });
            if (!response.ok) return void res.status(response.status).type(response.headers.get("content-type") ?? "application/json").send(await response.text());
            if (!response.headers.get("content-type")?.includes("text/event-stream")) {
                const data = await response.json();
                return void res.json(data);
            }
            const stopHeartbeat = openSseStream(res, signal, sseHeartbeatMs);
            const parser = createParser({ onEvent: (event) => {
                if (event.data === "[DONE]") { res.write("data: [DONE]\n\n"); return; }
                const data = JSON.parse(event.data);
                res.write(`${event.event ? `event: ${event.event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
            } });
            const decoder = new TextDecoder();
            const reader = response.body!.getReader();
            try {
                for (;;) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    parser.feed(decoder.decode(chunk.value, { stream: true }));
                }
                parser.feed(decoder.decode());
                parser.reset({ consume: true });
            } finally {
                stopHeartbeat();
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
            }
            res.end();
        } catch (error) {
            if (signal.aborted) return;
            const detail = sanitizeDiagnosticLine(error instanceof Error ? `${error.message} ${String((error.cause as { code?: string } | undefined)?.code ?? "")}` : String(error));
            console.error("[models] agent failed", protocol, model, detail);
            await logModelFailure(storage, `agent ${protocol} ${model} ${detail}`);
            modelErrorInfo(error);
            if (res.headersSent) {
                const event = protocol === "anthropic" ? { type: "error", ...failure } : protocol === "gemini" ? { error: { code: 500, status: "INTERNAL", message: modelErrorMessages.MODEL_FAILED } } : { type: "error", ...failure };
                res.end(`event: error\ndata: ${JSON.stringify(event)}\n\n`);
            } else res.status(502).json(failure);
        }
    });
}
