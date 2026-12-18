import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isTransientVideoQueryError, videoDownloadPending, videoQueryDelay, videoQueryLimit, ModelExecutionError, type LocalModelRequest, type ModelTaskTarget, type ModelTask, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import type { ModelCallUpstream } from "@infinite-canvas/shared/model-calls";
import type { FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";
import { toModelError } from "@infinite-canvas/model-runtime/execute";
import { executeModel, VideoDownloadRetryableError, type RemoteVideo } from "./execute.js";

type TaskRecord = { snapshot: ModelTask; fingerprint: string; remote?: RemoteVideo };
type Worker = { controller: AbortController; started: Promise<void>; done: Promise<void> };

const TRANSIENT_QUERY_CODES = new Set<ModelErrorCode>(["MODEL_NETWORK", "MODEL_TIMEOUT", "MODEL_BAD_GATEWAY", "MODEL_BUSY", "MODEL_LIMITED"]);
const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 60;
const MAX_VIDEO_POLL_DURATION_MS = 60 * 60 * 1000; // 非 CGER 长视频生成放宽至 60 分钟轮询窗口
const MAX_VIDEO_DOWNLOAD_RETRIES = 3;

/** 判断视频查单阶段是否为网络抖动、网关 502/503/504 或限流等可恢复瞬态异常（严禁因此作废原单或重新下单）。 */
export function isRecoverableVideoQueryError(scriptId: string | undefined, error: unknown): boolean {
    if (isTransientVideoQueryError(scriptId, error)) return true;
    return error instanceof ModelExecutionError && TRANSIENT_QUERY_CODES.has(error.code);
}

/** 计算下一次视频轮询等待时间：兼顾前 2 分钟快速反馈、数十分钟长视频平滑退避与连续网络抖动的指数退避。 */
export function computeVideoPollDelayMs(scriptId: string | undefined, startedAtMs: number, pollElapsedMs: number, consecutiveErrors: number): number {
    if (consecutiveErrors > 0) {
        const base = Math.min(30_000, 2_500 * (2 ** Math.min(consecutiveErrors - 1, 4)));
        const jitter = Math.floor(Math.random() * 500);
        return base + jitter;
    }
    if (scriptId === "cger-video") {
        return videoQueryDelay(scriptId, startedAtMs, false);
    }
    const spent = Math.max(0, performance.now() - startedAtMs);
    let targetInterval = 2_500;
    if (pollElapsedMs >= 30 * 60_000) targetInterval = 12_000;
    else if (pollElapsedMs >= 10 * 60_000) targetInterval = 8_000;
    else if (pollElapsedMs >= 2 * 60_000) targetInterval = 5_000;
    return Math.max(500, targetInterval - spent);
}

/** 页面展示用的错误码与模型服务说明。 */
export function modelErrorInfo(error: unknown): { code: ModelErrorCode; message?: string } {
    const mapped = toModelError(error);
    const { code, detail } = mapped instanceof ModelExecutionError ? mapped : new ModelExecutionError("MODEL_FAILED");
    logger.warn("Model execution failed", { name: error instanceof Error ? error.name : "Error", code });
    return { code, message: detail };
}

export function matchesTaskProject(snapshot: ModelTask, projectId?: string): boolean {
    if (!projectId) return true;
    const target = snapshot.target;
    if (!target) return false;
    return (target.page === "canvas" || target.page === "plugin") && target.projectId === projectId;
}

export type TaskListFilter = {
    taskIds?: readonly string[];
    projectId?: string;
    statuses?: readonly ModelTask["status"][];
};

export class ModelTasks {
    private workers = new Map<string, Worker>();
    private opening = new Map<string, Promise<ModelTask>>();
    private closing = false;
    private writeFailures = new Set<string>();
    private observers = new Map<string, Set<() => void>>();
    private listeners = new Set<(task: ModelTask) => void>();
    private readonly pollScale: number;
    readonly ready: Promise<void>;

    constructor(private storage: FsStorage, options?: { pollScale?: number }) {
        this.pollScale = options?.pollScale ?? 1;
        this.ready = this.restore();
    }

    subscribe(listener: (task: ModelTask) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private emitTask(snapshot: ModelTask) {
        this.wakeObservers(snapshot.taskId);
        for (const listener of this.listeners) {
            try { listener(snapshot); }
            catch (error) { logger.warn("任务变更推送监听异常", { taskId: snapshot.taskId, error }); }
        }
    }

    private wakeObservers(taskId: string) {
        for (const wake of this.observers.get(taskId) ?? []) wake();
    }

    private async restore() {
        for (const row of await this.storage.list("task")) {
            if (this.closing) break;
            const record = row.value as TaskRecord | null;
            if (!record || typeof record !== "object" || !record.snapshot) continue;
            const { status, code } = record.snapshot;
            if (record.remote && !record.remote.channelFingerprint && (status === "running" || status === "paused")) {
                if (status !== "paused" || code !== "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED") {
                    await this.storage.save("task", row.key, { ...record, snapshot: { ...record.snapshot, status: "paused", code: "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED", updatedAt: Date.now(), revision: randomUUID() } }, "models");
                }
                continue;
            }
            if (record.snapshot.status !== "running") continue;
            // 有远端订单号（含 receipt: 回执单号）的任务仅续查原单，绝不重发创建请求；无远端单号的在途任务标记为 interrupted 交由用户核对。
            if (record.remote) this.launch(record);
            else await this.storage.save("task", row.key, { ...record, snapshot: { ...record.snapshot, status: "interrupted", code: "MODEL_TASK_INTERRUPTED", updatedAt: Date.now(), revision: randomUUID() } }, "models");
        }
    }

    async submit(taskId: string, request: LocalModelRequest, target?: ModelTaskTarget): Promise<ModelTask> {
        await this.ready;
        if (this.closing) throw new ModelExecutionError("MODEL_UNAVAILABLE");
        if (request.action === "video-query") throw new ModelExecutionError("MODEL_CONFIG_MISSING");
        const fingerprint = createHash("sha256").update(JSON.stringify([request, target])).digest("hex");
        const opening = this.opening.get(taskId);
        if (opening) await opening.catch(() => undefined);
        const action = request.action;
        const create = async () => {
            const existing = await this.storage.read<TaskRecord>("task", taskId);
            if (existing?.value) {
                if (existing.value.fingerprint !== fingerprint) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                return existing.value.snapshot;
            }
            const createdAt = Date.now();
            const snapshot: ModelTask = { taskId, action, status: "running", model: request.call.model, target, createdAt, updatedAt: createdAt, revision: randomUUID() };
            const record: TaskRecord = { snapshot, fingerprint };
            await this.storage.save("task", taskId, record, "models");
            this.emitTask(snapshot);
            this.launch(record, request);
            return snapshot;
        };
        const pending = create();
        this.opening.set(taskId, pending);
        try { return await pending; } finally { if (this.opening.get(taskId) === pending) this.opening.delete(taskId); }
    }

    private launch(record: TaskRecord, request?: LocalModelRequest) {
        const { taskId } = record.snapshot;
        const active = this.workers.get(taskId);
        if (active || this.closing) return active?.started;
        const controller = new AbortController();
        const { signal } = controller;
        const save = async (patch: Partial<ModelTask>) => {
            const snapshot = { ...record.snapshot, ...patch, updatedAt: Date.now(), revision: randomUUID() };
            await this.storage.save("task", taskId, { ...record, snapshot }, "models");
            record.snapshot = snapshot;
            this.writeFailures.delete(taskId);
            this.emitTask(snapshot);
        };
        const started = request ? Promise.resolve() : save({ status: "running", code: undefined, message: undefined });
        const run = async () => {
            let reserved: RemoteVideo | undefined;
            let pendingWrite = Promise.resolve();
            let latestText = record.snapshot.text;
            // 只保存提交阶段的请求；后续查询按计划间隔重复，不写入任务记录。
            const upstream: ModelCallUpstream[] = [];
            const onText = (text: string) => {
                latestText = text;
                pendingWrite = pendingWrite.then(async () => {
                    if (latestText !== record.snapshot.text) await save({ text: latestText });
                });
                void pendingWrite.catch(() => {});
            };
            try {
                await started;
                if (request) {
                    const result = await executeModel(this.storage, request, signal, onText, {
                        taskId, onUpstream: (entry) => upstream.push(entry),
                        reserveReceipt: async receipt => {
                            await this.storage.save("task", taskId, { ...record, remote: receipt }, "models");
                            reserved = receipt;
                        },
                    }).catch(error => {
                        signal.throwIfAborted();
                        // Only a transport failure can switch submission to the saved receipt.
                        if (reserved && isTransientVideoQueryError(reserved.call.scriptId, error)) return reserved;
                        throw error;
                    });
                    await pendingWrite;
                    if (typeof result === "object" && "upstreamId" in result) {
                        record.remote = result;
                        await save({ upstream });
                    } else {
                        if (typeof result === "object" && "pending" in result) throw new ModelExecutionError("MODEL_RESULT_MISSING");
                        await save({ status: "completed", result, upstream });
                        return;
                    }
                }
                const remote = record.remote!;
                const baseLimit = videoQueryLimit(remote.call.scriptId);
                const maxAttempts = baseLimit === Infinity ? Infinity : Math.max(baseLimit, 720);
                const pollStartedAt = performance.now();
                let consecutiveTransientErrors = 0;
                let downloadFailures = 0;
                for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                    signal.throwIfAborted();
                    const attemptStarted = performance.now();
                    let result: Awaited<ReturnType<typeof executeModel>>;
                    try {
                        result = await executeModel(this.storage, { action: "video-query", call: remote.call }, signal, onText, { taskId, remote });
                        consecutiveTransientErrors = 0;
                    } catch (error) {
                        signal.throwIfAborted();
                        if (error instanceof VideoDownloadRetryableError) {
                            downloadFailures += 1;
                            if (remote.call.scriptId !== "cger-video" && downloadFailures >= MAX_VIDEO_DOWNLOAD_RETRIES) {
                                await save({ status: "paused", code: "MODEL_TASK_PAUSED", message: videoDownloadPending });
                                return;
                            }
                            await delay(Math.max(10, Math.round(Math.min(300_000, 2_500 * downloadFailures) * this.pollScale)), undefined, { signal });
                            continue;
                        }
                        if (!isRecoverableVideoQueryError(remote.call.scriptId, error)) throw error;
                        consecutiveTransientErrors += 1;
                        if (remote.call.scriptId !== "cger-video" && consecutiveTransientErrors >= MAX_CONSECUTIVE_TRANSIENT_ERRORS) {
                            await save({ status: "paused", code: "MODEL_TASK_PAUSED" });
                            return;
                        }
                        result = { pending: true };
                    }
                    if (typeof result === "object" && "collection" in result) {
                        await save({ status: "completed", result });
                        return;
                    }
                    const elapsedMs = performance.now() - pollStartedAt;
                    if (baseLimit !== Infinity && elapsedMs >= MAX_VIDEO_POLL_DURATION_MS) break;
                    if (attempt < maxAttempts) {
                        const waitMs = computeVideoPollDelayMs(remote.call.scriptId, attemptStarted, elapsedMs, consecutiveTransientErrors);
                        if (waitMs > 0) await delay(Math.max(10, Math.round(waitMs * this.pollScale)), undefined, { signal });
                    }
                }
                await save({ status: "paused", code: "MODEL_TASK_PAUSED" });
            } catch (error) {
                await pendingWrite.catch(() => {});
                if (signal.aborted) {
                    if (this.closing && (record.remote || reserved)) return;
                    await save(this.closing ? { status: "interrupted", code: "MODEL_TASK_INTERRUPTED" } : { status: "cancelled", code: "MODEL_TASK_CANCELLED" });
                } else {
                    const { code, message } = modelErrorInfo(error);
                    if (record.remote && code !== "MODEL_TASK_FAILED") {
                        const pauseCode: ModelErrorCode = code === "MODEL_VIDEO_CONNECTION_CHANGED" || code === "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED" || code === "CGER_REVIEW_REQUIRED"
                            ? code
                            : "MODEL_TASK_PAUSED";
                        const pauseMessage = code === "MODEL_TASK_PAUSED" ? message : undefined;
                        await save({ status: "paused", code: pauseCode, message: pauseMessage });
                    } else {
                        await save({ status: "failed", code, message, ...(request && { upstream }) });
                    }
                }
            }
        };
        const done = run().catch((error) => {
            this.writeFailures.add(taskId);
            this.wakeObservers(taskId);
            logger.error("Task could not be saved", { taskId, error });
        }).finally(() => this.workers.delete(taskId));
        this.workers.set(taskId, { controller, started, done });
        return started;
    }

    async list(filter?: TaskListFilter): Promise<ModelTask[]> {
        await this.ready;
        const statusSet = filter?.statuses?.length ? new Set(filter.statuses) : undefined;
        let snapshots: ModelTask[];
        if (filter?.taskIds !== undefined) {
            const uniqueIds = [...new Set(filter.taskIds.filter(Boolean))].slice(0, 500);
            const rows = await Promise.all(uniqueIds.map((id) => this.storage.read<TaskRecord>("task", id)));
            snapshots = rows
                .map((row) => row?.value?.snapshot)
                .filter((item): item is ModelTask => Boolean(item && typeof item.taskId === "string"));
        } else {
            const rows = await this.storage.list("task");
            snapshots = rows
                .map((row) => (row.value as TaskRecord | null)?.snapshot)
                .filter((item): item is ModelTask => Boolean(item && typeof item.taskId === "string"));
        }
        return snapshots
            .filter((item) => matchesTaskProject(item, filter?.projectId) && (!statusSet || statusSet.has(item.status)))
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async read(taskId: string, after: string | undefined, signal: AbortSignal, maxWaitMs?: number): Promise<ModelTask> {
        await this.ready;
        // 先订阅再读，终态即使恰好写在两者之间也不会漏掉。
        let wake!: () => void;
        const changed = new Promise<void>((resolve) => { wake = resolve; });
        const observers = this.observers.get(taskId) ?? new Set();
        this.observers.set(taskId, observers);
        observers.add(wake);
        signal.addEventListener("abort", wake, { once: true });
        let holdTimer: ReturnType<typeof setTimeout> | undefined;
        if (maxWaitMs !== undefined && maxWaitMs > 0) {
            holdTimer = setTimeout(wake, maxWaitMs);
            holdTimer.unref?.();
        }
        try {
            signal.throwIfAborted();
            const row = await this.storage.read<TaskRecord>("task", taskId);
            if (!row?.value) throw new ModelExecutionError("MODEL_TASK_MISSING");
            if (this.writeFailures.has(taskId)) throw new ModelExecutionError("MODEL_UNAVAILABLE");
            const task = row.value.snapshot;
            if (task.status !== "running" || task.revision !== after) return task;
            await changed;
            signal.throwIfAborted();
            if (this.writeFailures.has(taskId)) throw new ModelExecutionError("MODEL_UNAVAILABLE");
            return (await this.storage.read<TaskRecord>("task", taskId))!.value!.snapshot;
        } finally {
            if (holdTimer) clearTimeout(holdTimer);
            observers.delete(wake);
            if (!observers.size) this.observers.delete(taskId);
            signal.removeEventListener("abort", wake);
        }
    }

    async resume(taskId: string) {
        await this.ready;
        if (this.closing) throw new ModelExecutionError("MODEL_UNAVAILABLE");
        const row = await this.storage.read<TaskRecord>("task", taskId);
        if (!row?.value) throw new ModelExecutionError("MODEL_TASK_MISSING");
        this.writeFailures.delete(taskId);
        if ((row.value.snapshot.status === "paused" || row.value.snapshot.status === "interrupted") && row.value.remote?.channelFingerprint) {
            await this.workers.get(taskId)?.done;
            const latest = await this.storage.read<TaskRecord>("task", taskId);
            if (latest?.value && (latest.value.snapshot.status === "paused" || latest.value.snapshot.status === "interrupted") && latest.value.remote?.channelFingerprint) {
                await this.launch(latest.value);
            }
        }
    }

    async cancel(taskId: string) {
        await this.ready;
        await this.opening.get(taskId)?.catch(() => undefined);
        const worker = this.workers.get(taskId);
        if (worker) {
            worker.controller.abort();
            await worker.done;
            return;
        }
        const row = await this.storage.read<TaskRecord>("task", taskId);
        if (row?.value && (row.value.snapshot.status === "paused" || row.value.snapshot.status === "running")) {
            const snapshot: ModelTask = { ...row.value.snapshot, status: "cancelled", code: "MODEL_TASK_CANCELLED", message: undefined, updatedAt: Date.now(), revision: randomUUID() };
            await this.storage.save("task", taskId, { ...row.value, snapshot }, "models");
            this.writeFailures.delete(taskId);
            this.emitTask(snapshot);
        }
    }

    async close() {
        this.closing = true;
        await this.ready.catch(() => undefined);
        await Promise.allSettled(this.opening.values());
        for (const worker of this.workers.values()) worker.controller.abort();
        await Promise.allSettled([...this.workers.values()].map((worker) => worker.done));
        for (const callbacks of this.observers.values()) {
            for (const wake of callbacks) wake();
        }
        this.observers.clear();
        this.listeners.clear();
    }
}
