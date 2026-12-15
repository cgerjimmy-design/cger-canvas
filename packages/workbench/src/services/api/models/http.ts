import { createParser } from "eventsource-parser";
import { assertModelTaskTarget, modelAssetUrl, modelErrorMessages, ModelExecutionError, type LocalModelRequest, type ModelAsset, type ModelMediaInput, type ModelSource, type ModelStreamEvent, type ModelTask } from "@infinite-canvas/shared/model-http";
import type { ModelCall, ModelTextEvent } from "@infinite-canvas/shared/model-execution";
import { openLocalSocket, subscribeRuntimeWake } from "@workbench/lib/local-socket";
import { storage } from "@workbench/services/storage/runtime";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { channelWrites } from "@workbench/stores/use-config-store";
import { workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { callScriptsSaved } from "@workbench/stores/use-call-script-store";
import type { ModelAdapter, ModelRequestOptions, ModelTaskPushKind, ModelTasksBatchQuery } from "./types";
import { observeModels } from "./observe";

const LONG_POLL_CLIENT_TIMEOUT_MS = 32_000;
const BATCH_QUERY_TIMEOUT_MS = 15_000;

class EndpointNotFoundError extends Error {
    constructor() {
        super("ENDPOINT_NOT_FOUND");
    }
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | undefined) {
    (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
}

async function taskRequest(url: string, init: RequestInit, allow404Fallback = false) {
    try {
        const response = await fetch(url, init);
        if (response.ok) return response;
        if (allow404Fallback && response.status === 404) throw new EndpointNotFoundError();
        const body = await response.json().catch(() => null);
        const error = body?.error;
        throw error && typeof error.code === "string" && Object.hasOwn(modelErrorMessages, error.code)
            ? new ModelExecutionError(error.code, error.message)
            : new ModelExecutionError("MODEL_UNAVAILABLE");
    } catch (error) {
        init.signal?.throwIfAborted();
        if (allow404Fallback && error instanceof EndpointNotFoundError) throw error;
        throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_UNAVAILABLE");
    }
}

async function readTaskResponse(url: string, init: RequestInit, allow404Fallback = false): Promise<ModelTask> {
    const response = await taskRequest(url, init, allow404Fallback);
    return response.json().catch(() => {
        init.signal?.throwIfAborted();
        throw new ModelExecutionError("MODEL_UNAVAILABLE");
    });
}

function isTransientTaskTransportError(error: unknown): boolean {
    return error instanceof ModelExecutionError && ["MODEL_UNAVAILABLE", "MODEL_NETWORK", "MODEL_TIMEOUT", "MODEL_BAD_GATEWAY", "MODEL_BUSY"].includes(error.code);
}

function waitWithWake(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        let settled = false;
        let unsubscribeWake: (() => void) | undefined;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubscribeWake?.();
            signal?.removeEventListener("abort", finish);
            if (signal?.aborted) reject(signal.reason);
            else resolve();
        };
        const timer = setTimeout(finish, ms);
        unrefTimer(timer);
        signal?.addEventListener("abort", finish, { once: true });
        unsubscribeWake = subscribeRuntimeWake(() => finish());
    });
}

type TaskWatcher = { taskId: string; revision: string; resolve: (task: ModelTask) => void; reject: (reason: unknown) => void };
const watchers = new Set<TaskWatcher>();
const taskSubscribers = new Set<(tasks: readonly ModelTask[], kind: ModelTaskPushKind) => void>();
let polling: AbortController | undefined;
let pollingRunning = false;
let closeEventsSocket: (() => void) | undefined;
let detachWakeSubscription: (() => void) | undefined;
let reconcilingWatchers: Promise<void> | undefined;

function deliverSnapshotToWatchers(snapshot: ModelTask) {
    let delivered = false;
    for (const item of [...watchers]) {
        if (item.taskId !== snapshot.taskId) continue;
        if (snapshot.status !== "running" || snapshot.revision !== item.revision) {
            if (watchers.delete(item)) {
                item.resolve(snapshot);
                delivered = true;
            }
        }
    }
    return delivered;
}

function notifyTaskSubscribers(list: readonly ModelTask[], kind: ModelTaskPushKind) {
    if (!list.length) return;
    for (const item of list) deliverSnapshotToWatchers(item);
    for (const listener of taskSubscribers) {
        try {
            listener(list, kind);
        } catch (error) {
            console.error("[models/http] task subscriber error", error);
        }
    }
}

async function queryTasksBatch(query: ModelTasksBatchQuery, signal?: AbortSignal): Promise<ModelTask[]> {
    signal?.throwIfAborted();
    const ids = query.taskIds ? [...new Set(query.taskIds.filter(Boolean))] : undefined;
    if (ids && ids.length === 0 && !query.projectId) return [];
    const timeout = AbortSignal.timeout(BATCH_QUERY_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
        let response: Response;
        if (!query.projectId && ids && ids.length > 0 && ids.length <= 24) {
            const params = new URLSearchParams({ ids: ids.join(",") });
            if (query.status?.length) params.set("status", query.status.join(","));
            response = await taskRequest(`/api/models/tasks?${params.toString()}`, { signal: mergedSignal }, true);
        } else {
            response = await taskRequest("/api/models/tasks/query", {
                method: "POST",
                headers: { "content-type": "application/json" },
                signal: mergedSignal,
                body: JSON.stringify({
                    ...(ids?.length ? { taskIds: ids } : {}),
                    ...(query.projectId ? { projectId: query.projectId } : {}),
                    ...(query.status?.length ? { status: query.status } : {}),
                }),
            }, true);
        }
        const payload = (await response.json().catch(() => null)) as { tasks?: unknown } | null;
        signal?.throwIfAborted();
        if (!payload || !Array.isArray(payload.tasks)) return [];
        const list = payload.tasks as ModelTask[];
        for (const snapshot of list) deliverSnapshotToWatchers(snapshot);
        return list;
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof EndpointNotFoundError && ids?.length) {
            const settled = await Promise.allSettled(ids.map((id) => readSingleTask(id, signal)));
            const list = settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
            for (const snapshot of list) deliverSnapshotToWatchers(snapshot);
            return list;
        }
        throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_UNAVAILABLE");
    }
}

function readSingleTask(taskId: string, signal?: AbortSignal): Promise<ModelTask> {
    return readTaskResponse(`/api/models/task/${encodeURIComponent(taskId)}`, { signal });
}

async function reconcileWatchersNow() {
    if (!watchers.size) return;
    if (reconcilingWatchers) return reconcilingWatchers;
    const taskIds = [...new Set([...watchers].map((item) => item.taskId))];
    reconcilingWatchers = queryTasksBatch({ taskIds })
        .then((list) => {
            if (list.length) notifyTaskSubscribers(list, "snapshot");
        })
        .catch(() => undefined)
        .finally(() => {
            reconcilingWatchers = undefined;
        });
    return reconcilingWatchers;
}

function syncRealtimeChannels() {
    const active = watchers.size > 0 || taskSubscribers.size > 0;
    if (!active) {
        closeEventsSocket?.();
        closeEventsSocket = undefined;
        detachWakeSubscription?.();
        detachWakeSubscription = undefined;
        return;
    }
    if (!detachWakeSubscription) {
        detachWakeSubscription = subscribeRuntimeWake(() => {
            void reconcileWatchersNow();
            polling?.abort();
        });
    }
    if (!closeEventsSocket && typeof WebSocket !== "undefined" && typeof window !== "undefined") {
        closeEventsSocket = openLocalSocket(
            "/api/models/events",
            (type, data) => {
                if (type === "snapshot" && data && Array.isArray((data as { tasks?: unknown }).tasks)) {
                    notifyTaskSubscribers((data as { tasks: ModelTask[] }).tasks, "snapshot");
                } else if (type === "task" && data && typeof (data as ModelTask).taskId === "string") {
                    notifyTaskSubscribers([data as ModelTask], "task");
                }
            },
            undefined,
            {
                onReconnect: () => {
                    void reconcileWatchersNow();
                    polling?.abort();
                },
            },
        );
    }
}

if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => {
        closeEventsSocket?.();
        closeEventsSocket = undefined;
        detachWakeSubscription?.();
        detachWakeSubscription = undefined;
        polling?.abort();
    });
}

// 所有生成共用单条长轮询 + WebSocket 双通道：
// 1. 批量跑 10+ 分镜绝不占满浏览器同源 6 连接上限；
// 2. 遇到断网、休眠、5 分钟连接轮转等瞬态异常时保留 watchers 指数退避自愈，绝不一锅端杀死在途监听！
async function pollChanges() {
    if (pollingRunning) {
        polling?.abort();
        return;
    }
    pollingRunning = true;
    let consecutiveFailures = 0;
    try {
        while (watchers.size) {
            const batch = [...watchers];
            const controller = new AbortController();
            const cycleTimeout = AbortSignal.timeout(LONG_POLL_CLIENT_TIMEOUT_MS);
            const requestSignal = AbortSignal.any([controller.signal, cycleTimeout]);
            polling = controller;
            try {
                const snapshot = await readTaskResponse("/api/models/task/changes", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    signal: requestSignal,
                    body: JSON.stringify(batch.map(({ taskId, revision }) => ({ taskId, revision }))),
                });
                consecutiveFailures = 0;
                // 服务端 25s 优雅轮转可能返回原 revision 的 running 快照；仅在状态/版本推进时唤醒对应 watcher，否则自动进入下一轮短周期续订
                let anyAdvanced = false;
                for (const item of batch) {
                    if (item.taskId !== snapshot.taskId) continue;
                    if (snapshot.status !== "running" || snapshot.revision !== item.revision) {
                        if (watchers.delete(item)) {
                            item.resolve(snapshot);
                            anyAdvanced = true;
                        }
                    }
                }
                if (!anyAdvanced && watchers.size && !controller.signal.aborted) {
                    await waitWithWake(60).catch(() => undefined);
                }
            } catch (error) {
                if (controller.signal.aborted) {
                    continue;
                }
                if (cycleTimeout.aborted || isTransientTaskTransportError(error)) {
                    consecutiveFailures += 1;
                    const delayMs = cycleTimeout.aborted
                        ? 150
                        : Math.min(5_000, 500 * 2 ** Math.min(consecutiveFailures - 1, 4));
                    await waitWithWake(delayMs).catch(() => undefined);
                    await reconcileWatchersNow();
                    continue;
                }
                for (const item of batch) {
                    if (watchers.delete(item)) item.reject(error);
                }
            } finally {
                if (polling === controller) polling = undefined;
            }
        }
    } finally {
        pollingRunning = false;
        syncRealtimeChannels();
    }
}

async function waitForChange(task: ModelTask, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<ModelTask>();
    const watcher: TaskWatcher = { taskId: task.taskId, revision: task.revision, resolve, reject };
    watchers.add(watcher);
    syncRealtimeChannels();
    const abort = () => {
        if (watchers.delete(watcher)) {
            syncRealtimeChannels();
        }
        reject(signal?.reason);
        polling?.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    void pollChanges();
    try {
        return await promise;
    } finally {
        signal?.removeEventListener("abort", abort);
        if (watchers.delete(watcher)) {
            syncRealtimeChannels();
        }
    }
}

async function readTaskResilient(taskId: string, signal?: AbortSignal, maxTransientRetries = 6): Promise<ModelTask> {
    let attempt = 0;
    for (;;) {
        signal?.throwIfAborted();
        try {
            return await readSingleTask(taskId, signal);
        } catch (error) {
            signal?.throwIfAborted();
            if (!isTransientTaskTransportError(error) || attempt >= maxTransientRetries) throw error;
            attempt += 1;
            await waitWithWake(Math.min(4_000, 400 * 2 ** (attempt - 1)), signal);
        }
    }
}

const tasks: NonNullable<ModelAdapter["tasks"]> = {
    read(taskId, signal) {
        return readSingleTask(taskId, signal);
    },
    queryMany(query, signal) {
        return queryTasksBatch(query, signal);
    },
    subscribe(listener) {
        taskSubscribers.add(listener);
        syncRealtimeChannels();
        return () => {
            taskSubscribers.delete(listener);
            syncRealtimeChannels();
        };
    },
    async wait(taskId, { signal, onText, resume, target, onTerminalFailure } = {}) {
        let snapshot = await readTaskResilient(taskId, signal);
        assertModelTaskTarget(snapshot, taskId, target);
        if (resume && (snapshot.status === "paused" || snapshot.status === "interrupted")) {
            signal?.throwIfAborted();
            await taskRequest(`/api/models/task/${encodeURIComponent(taskId)}/resume`, { method: "POST", signal });
            snapshot = await readTaskResilient(taskId, signal);
        }
        let previousText: string | undefined;
        for (;;) {
            signal?.throwIfAborted();
            assertModelTaskTarget(snapshot, taskId, target);
            if (snapshot.text !== undefined && snapshot.text !== previousText) {
                previousText = snapshot.text;
                onText?.(snapshot.text, snapshot);
            }
            if (snapshot.status === "completed") return snapshot;
            if (snapshot.status !== "running") {
                if (snapshot.status === "failed" || snapshot.status === "interrupted" || snapshot.status === "cancelled") {
                    onTerminalFailure?.(snapshot);
                }
                throw new ModelExecutionError(snapshot.code ?? "MODEL_FAILED", snapshot.message);
            }
            snapshot = await waitForChange(snapshot, signal);
        }
    },
    async cancel(taskId, target, signal) {
        if (target) {
            const snapshot = await tasks.read(taskId, signal);
            assertModelTaskTarget(snapshot, taskId, target);
            if (snapshot.status !== "running") return snapshot;
        }
        signal?.throwIfAborted();
        await taskRequest(`/api/models/task/${encodeURIComponent(taskId)}/cancel`, { method: "POST", signal });
        if (target) {
            const result = await tasks.read(taskId, signal);
            assertModelTaskTarget(result, taskId, target);
            return result;
        }
    },
};

export function createHttpModels(): ModelAdapter {
    async function source(input: ModelMediaInput, collection: "images" | "media", signal?: AbortSignal): Promise<ModelSource> {
        signal?.throwIfAborted();
        if (input.storageKey) return { collection, key: input.storageKey };
        if (!input.url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        const saved = storedAssetFromUrl(input.url);
        if (saved) return saved;
        if (/^https?:/.test(input.url)) return { url: input.url };
        if (!/^(blob:|data:)/.test(input.url)) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        try {
            const response = await fetch(input.url, { signal });
            if (!response.ok) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
            const key = `reference:${crypto.randomUUID()}`;
            await storage[collection].setItem(key, await response.blob());
            signal?.throwIfAborted();
            return { collection, key };
        } catch {
            signal?.throwIfAborted();
            throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        }
    }

    async function executeLegacyStream<T>(action: LocalModelRequest["action"], call: ModelCall, payload: Omit<LocalModelRequest, "action" | "call">, options?: ModelRequestOptions & { onEvent?: (event: ModelTextEvent) => void }): Promise<T> {
        const { groupId, model, scriptId, script, systemPrompt, reasoningEffort } = call;
        const response = await fetch("/api/models/execute", {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: options?.signal,
            body: JSON.stringify({ action, call: { groupId, model, scriptId, script, systemPrompt, reasoningEffort }, ...payload } satisfies LocalModelRequest),
        });
        if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream")) throw new ModelExecutionError("MODEL_UNAVAILABLE");
        let completed = false;
        let result: T;
        const parser = createParser({
            onEvent: ({ data }) => {
                const event = JSON.parse(data) as ModelStreamEvent<T>;
                if (event.type === "error") throw Object.hasOwn(modelErrorMessages, event.code) ? new ModelExecutionError(event.code, event.message) : new ModelExecutionError("MODEL_FAILED");
                if (event.type === "text") options?.onEvent?.(event);
                if (event.type === "upstream") event.upstream.forEach((entry) => options?.onUpstream?.(entry));
                if (event.type === "result") {
                    completed = true;
                    result = event.result;
                }
            },
        });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        try {
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                parser.feed(decoder.decode(chunk.value, { stream: true }));
            }
            parser.feed(decoder.decode());
            parser.reset({ consume: true });
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
        options?.signal?.throwIfAborted();
        if (!completed) throw new ModelExecutionError("MODEL_UNAVAILABLE");
        return result!;
    }

    async function execute<T>(action: LocalModelRequest["action"], call: ModelCall, payload: Omit<LocalModelRequest, "action" | "call">, options?: ModelRequestOptions & { onEvent?: (event: ModelTextEvent) => void }): Promise<T> {
        const { groupId, model, scriptId, script, systemPrompt, reasoningEffort } = call;
        try {
            await Promise.all([channelWrites.flush(), callScriptsSaved, workspaceConfigWrites.flush()]);
            options?.signal?.throwIfAborted();
            // 全部生成动作统一优先走短连接 202 异步 Task + 共享单通道（WS + 批量长轮询），
            // 彻底根治多镜并发占满浏览器同源 6 连接池导致的假死与长 HTTP 断流丢回显。
            const taskId = options?.taskId ?? crypto.randomUUID();
            await options?.beforeSubmit?.();
            options?.signal?.throwIfAborted();
            const allowLegacyFallback = !options?.taskId && action !== "video";
            const submitOnce = async (): Promise<ModelTask> => {
                try {
                    const snapshot = await readTaskResponse(
                        "/api/models/task",
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({
                                taskId,
                                target: options?.target,
                                request: { action, call: { groupId, model, scriptId, script, systemPrompt, reasoningEffort }, ...payload },
                            }),
                        },
                        allowLegacyFallback,
                    );
                    assertModelTaskTarget(snapshot, taskId, options?.target);
                    return snapshot;
                } catch (submitError) {
                    if (allowLegacyFallback && submitError instanceof EndpointNotFoundError) throw submitError;
                    // 若提交回包阶段遭遇瞬时断网，绝不重发 POST 二次扣费！仅用只读 GET 探测该 taskId 是否已被服务端受理
                    if (isTransientTaskTransportError(submitError) && !options?.signal?.aborted) {
                        await waitWithWake(400, options?.signal).catch(() => undefined);
                        const recovered = await readSingleTask(taskId, options?.signal).catch(() => null);
                        if (recovered) {
                            assertModelTaskTarget(recovered, taskId, options?.target);
                            return recovered;
                        }
                    }
                    throw submitError;
                }
            };

            const submission = submitOnce();
            if (options?.onTaskSubmission) {
                // 防止调用方提前取消时出现未捕获的悬空 rejection
                void submission.catch(() => undefined);
                options.onTaskSubmission(submission);
            }
            let submitted: ModelTask;
            try {
                submitted = await submission;
            } catch (error) {
                if (allowLegacyFallback && error instanceof EndpointNotFoundError) {
                    return await executeLegacyStream<T>(action, call, payload, options);
                }
                throw error;
            }
            if (!options?.onTaskSubmission && options?.signal?.aborted && options.signal.reason?.message === "task-stop") {
                await tasks.cancel(taskId, options?.target);
            }
            options?.signal?.throwIfAborted();
            const reportUpstream = (task: ModelTask) => task.upstream?.forEach((entry) => options?.onUpstream?.(entry));
            if (action === "video") {
                // 等本地服务完成远端接单，调用记录才能带上实际请求；提交失败时与网页模式一样直接报错。
                while (submitted.status === "running" && !submitted.upstream) {
                    submitted = await waitForChange(submitted, options?.signal);
                }
                reportUpstream(submitted);
                if (submitted.status === "failed") throw new ModelExecutionError(submitted.code!, submitted.message);
                return { id: taskId } as T;
            }
            const snapshot = await tasks.wait(taskId, {
                signal: options?.signal,
                target: options?.target,
                onTerminalFailure: (task) => {
                    reportUpstream(task);
                    options?.onTerminal?.();
                },
                onText: (text) => options?.onEvent?.({ type: "text", text }),
            });
            reportUpstream(snapshot);
            return snapshot.result as T;
        } catch (error) {
            options?.signal?.throwIfAborted();
            throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_UNAVAILABLE");
        }
    }
    return observeModels({
        tasks,
        async generateImages(request, options) {
            const images = await Promise.all(request.images.map((image) => source(image, "images", options?.signal)));
            return (await execute<ModelAsset[]>("image", request.call, { prompt: request.prompt, images, options: request.options }, options)).map(modelAssetUrl);
        },
        async generateAudio(request, options) {
            return modelAssetUrl(await execute<ModelAsset>("audio", request.call, { prompt: request.prompt, options: request.options }, options));
        },
        async generateText(request, options) {
            const messages = await Promise.all(
                request.messages.map(async (message) => ({
                    role: message.role,
                    content:
                        typeof message.content === "string"
                            ? message.content
                            : await Promise.all(
                                  message.content.map(async (part) =>
                                      part.type === "text" ? part : { type: "image_url" as const, image_url: await source(part.image_url, "images", options.signal) },
                                  ),
                              ),
                })),
            );
            return execute<string>("text", request.call, { messages }, options);
        },
        async createVideoTask(request, options) {
            const [images, videos, audios] = await Promise.all([
                Promise.all(request.images.map((image) => source(image, "images", options?.signal))),
                Promise.all((request.videos || []).map((video) => source(video, "media", options?.signal))),
                Promise.all((request.audios || []).map((audio) => source(audio, "media", options?.signal))),
            ]);
            return execute<{ id: string }>("video", request.call, { prompt: request.prompt, images, videos, audios, options: request.options }, options);
        },
        async queryVideoTask(request, options) {
            const task = await tasks.wait(request.taskId, { signal: options?.signal, target: options?.target, onTerminalFailure: options?.onTerminal });
            const asset = task.result as ModelAsset;
            return { status: "completed", result: { url: modelAssetUrl(asset), mimeType: asset.mimeType } };
        },
        async fetchText(config, protocol, url, init) {
            await channelWrites.flush();
            const headers = new Headers(init?.headers);
            const protocolHeaders = Object.fromEntries(["anthropic-version", "anthropic-beta", "openai-beta"].filter((name) => headers.has(name)).map((name) => [name, headers.get(name)!]));
            try {
                return await fetch("/api/models/agent", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    signal: init?.signal,
                    body: JSON.stringify({
                        groupId: config.groupId,
                        model: config.model,
                        protocol,
                        protocolHeaders,
                        stream: protocol === "gemini" ? new URL(url).searchParams.get("alt") === "sse" : Boolean(JSON.parse(init!.body as string).stream),
                        body: JSON.parse(init!.body as string),
                    }),
                });
            } catch {
                init?.signal?.throwIfAborted();
                throw new ModelExecutionError("MODEL_UNAVAILABLE");
            }
        },
    });
}
