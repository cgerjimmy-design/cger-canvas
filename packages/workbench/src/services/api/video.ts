import type { CatalogLabel } from "@workbench/lib/cger-catalog";
import { nanoid } from "nanoid";
import { videoDownloadPending, videoQueryDelay, videoQueryLimit, modelAssetUrl, type ModelAsset, ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import { subscribeRuntimeWake } from "@workbench/lib/local-socket";

import { clampVideoSeconds, computeVideoSize, inferVideoRatio } from "@workbench/lib/media-size";
import { readMediaBlob, uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { boolConfig, channelWrites, encodeGroupModel, findGroupModel, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import { models } from "./models/runtime";
import type { ModelRequestOptions, VideoGenerationResult, VideoGenerationTask, VideoGenerationTaskState } from "./models/types";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";

type VideoMediaOptions = ModelRequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[] };

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    const task = await createVideoGenerationTask(config, prompt, references, options);
    const query = () => waitForVideoGenerationTask(config, task, options);
    if (task.scriptId !== "cger-video" || models.tasks || task.result || !options?.signal) return query();
    const source = await receiveVideo(query, options.signal, () => {}, true);
    if ("external" in source) return { url: source.external.url };
    return typeof source.input === "string" ? { url: source.input } : { blob: source.input };
}

// 每笔任务的随机标识参与摘要，待查记录不保存渠道凭据。
export function videoChannelFingerprint(config: AiConfig, model: string, token: string) {
    const target = findGroupModel(config, model);
    if (!target?.model) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
    return modelConnectionFingerprint(token, target.channel, target.group);
}

type VideoPollOptions = ModelRequestOptions & { onWaiting?: (refresh: (() => void) | null, interrupted: boolean, review?: boolean) => void };

export async function waitForVideoGenerationTask(config: AiConfig | (() => Promise<AiConfig>), task: VideoGenerationTask, options?: VideoPollOptions): Promise<VideoGenerationResult> {
    const limit = videoQueryLimit(task.scriptId);
    for (let attempt = 1; attempt <= limit; attempt++) {
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const current = typeof config === "function" ? await config() : config;
        options?.signal?.throwIfAborted();
        const started = performance.now();
        let state: VideoGenerationTaskState;
        try {
            state = await pollVideoGenerationTask(current, task, { ...options, followVideo: true });
        } catch (error) {
            // Saved tasks carry their original script, including older review errors.
            if (task.scriptId !== "cger-video" || !(error instanceof ModelExecutionError) || error.code !== "CGER_REVIEW_REQUIRED" ||
                !/^(job_[a-f0-9]{32}|receipt:[a-f0-9-]{36})$/i.test(task.id) || !options?.onWaiting) throw error;
            await delay(60000, options.signal, (refresh, interrupted) => options.onWaiting?.(refresh, interrupted, true));
            continue;
        }
        if (state.status === "completed") return state.result;
        if (state.status === "failed") {
            const error = new ModelExecutionError("MODEL_TASK_FAILED", state.error || undefined);
            error.name = "VideoTaskFailed";
            throw error;
        }
        if (attempt === limit) break;
        await delay(videoQueryDelay(task.scriptId, started, state.interrupted), options?.signal, options?.onWaiting, state.interrupted);
    }
    throw new ModelExecutionError("MODEL_TASK_PAUSED", "查询已超时，生成结果尚未确认。请继续查询原任务，避免重复提交。");
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

export function isLocalVideoPending(error: unknown) {
    return error instanceof ModelExecutionError && ["MODEL_UNAVAILABLE", "MODEL_TASK_PAUSED", "MODEL_VIDEO_CONNECTION_CHANGED", "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED"].includes(error.code);
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    const model = config.model || config.videoModel;
    const requestConfig = resolveModelRequestConfig(config, model);
    const ratio = inferVideoRatio(config.size);
    const details = findGroupModel(config, model)?.model;
    const catalog = details?.catalog;
    const billable = requestConfig.scriptId === "cger-video" ? catalog : undefined;
    const { seconds, resolution } = videoQuoteSpec(config, billable);
    if (billable) {
        if (!resolution) throw new ModelExecutionError("MODEL_FAILED", "请选择此线路支持的清晰度 " + billable.resolutions?.join(" / "));
        if (billable.seconds?.length && !billable.seconds.includes(Number(seconds))) throw new ModelExecutionError("MODEL_FAILED", "此线路不支持当前秒数，请在视频设置中选择时长。" + billable.summary);
        if (ratio !== "auto" && billable.ratios?.length && !billable.ratios.includes(ratio)) throw new ModelExecutionError("MODEL_FAILED", "本线路支持的画面比例为 " + billable.ratios.join(" / "));
    }
    const result = await models.createVideoTask({
        call: requestConfig, prompt,
        images: references.map((image) => ({ url: image.url || image.dataUrl, storageKey: image.storageKey })),
        videos: options?.videos?.map((video) => ({ url: video.url, storageKey: video.storageKey })),
        audios: options?.audios?.map((audio) => ({ url: audio.url, storageKey: audio.storageKey })),
        options: { seconds, size: normalizeVideoSize(config.size, config.vquality), resolution, ratio: ratio === "auto" ? "16:9" : ratio, generateAudio: boolConfig(config.videoGenerateAudio, true), watermark: boolConfig(config.videoWatermark, false), mode: resolveVideoMode(config.videoMode, references.length) },
    }, options);
    const identity = { model: encodeGroupModel(requestConfig.groupId, requestConfig.model), scriptId: requestConfig.scriptId, script: requestConfig.script };
    return "id" in result ? { ...identity, id: result.id } : { ...identity, id: nanoid(), result: result.result };
}

export async function waitForLocalVideo(taskId: string, options?: ModelRequestOptions & { resume?: boolean }): Promise<VideoGenerationResult> {
    const snapshot = await models.tasks!.wait(taskId, { signal: options?.signal, target: options?.target, resume: options?.resume, onTerminalFailure: options?.onTerminal });
    const asset = snapshot.result as ModelAsset;
    return { url: modelAssetUrl(asset), mimeType: asset.mimeType };
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: ModelRequestOptions): Promise<VideoGenerationTaskState> {
    if (models.tasks && !task.result) return { status: "completed", result: await waitForLocalVideo(task.id, options) };
    await Promise.all([callScriptsReady, channelWrites.flush()]);
    if (!task.scriptId) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const requestConfig = resolveModelRequestConfig(config, task.model, task.scriptId);
    if (task.result) return { status: "completed", result: task.result };
    return models.queryVideoTask({ call: { ...requestConfig, script: task.script }, taskId: task.id }, options);
}

export async function storeGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal): Promise<UploadedFile> {
    const source = await resolveGeneratedVideo(result, signal);
    return "external" in source ? source.external : uploadMediaFile(source.input, "video", signal);
}

class InterruptedDownload extends ModelExecutionError {
    constructor() { super("MODEL_RESULT_MISSING", videoDownloadPending); }
}

// Repeat only the original, ownership-checked query and transfer. Never retry the commit or POST.
export async function receiveVideo(query: () => Promise<VideoGenerationResult>, signal: AbortSignal,
    show: (label: string, refresh?: (() => void) | null) => void, cger: boolean) {
    for (let retries = 0; ; retries++) {
        signal.throwIfAborted();
        const result = await query();
        try {
            return await resolveGeneratedVideo(result, signal, show, true, cger);
        } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof InterruptedDownload) || retries >= 3) throw error;
            await delay(2500, signal, refresh => show("已生成 · 正在补下载 " + (retries + 1) + "/3", refresh));
        }
    }
}

export async function resolveGeneratedVideo(result: VideoGenerationResult, signal?: AbortSignal, show?: (label: string) => void, requireLocal = false, cger = false): Promise<{ input: string | Blob } | { external: UploadedFile & { url: string } }> {
    signal?.throwIfAborted();
    if (result.blob) return { input: result.blob };
    if (result.url) {
        if (!/^https?:\/\//i.test(result.url) || !URL.canParse(result.url)) return { input: result.url };
        const fallbackUrl =
            typeof result.fallbackUrl === "string" &&
            result.fallbackUrl !== result.url &&
            /^https?:\/\//i.test(result.fallbackUrl) &&
            URL.canParse(result.fallbackUrl)
                ? result.fallbackUrl
                : undefined;
        const candidates = fallbackUrl ? [result.url, fallbackUrl] : [result.url];
        let lastError: unknown;
        for (let idx = 0; idx < candidates.length; idx++) {
            const targetUrl = candidates[idx];
            const isPrimaryWithFallback = idx === 0 && Boolean(fallbackUrl);
            try {
                show?.(idx === 0 ? "已生成 · 正在下载" : "已生成 · 正在通过备用线路下载");
                const idleMs = isPrimaryWithFallback ? 18_000 : cger || idx > 0 ? 40_000 : undefined;
                const input = await readMediaBlob(undefined, targetUrl, { signal, idleMs });
                if (!input.size || /^(text\/|application\/(json|xml))/i.test(input.type)) throw new TypeError("EMPTY_VIDEO");
                // Expired links or CDN error pages can return HTML/JSON under a video MIME type.
                if (cger || fallbackUrl) {
                    const prefix = await input.slice(0, 80).text();
                    if (/^\s*(?:[<{\[]|AccessDenied|Forbidden|Bad Gateway|Unauthorized)/i.test(prefix))
                        throw new TypeError("Invalid video response");
                    signal?.throwIfAborted();
                }
                show?.("已生成 · 正在保存");
                return { input };
            } catch (error) {
                signal?.throwIfAborted();
                lastError = error;
                // 首跳直连海外上游 CDN 遭遇 CORS TypeError、超时或异常页时，同次无缝切换 VPS fallbackUrl 兜底下载
                if (isPrimaryWithFallback) continue;
            }
        }
        signal?.throwIfAborted();
        if (cger) {
            if (lastError instanceof TypeError || lastError instanceof DOMException) throw new InterruptedDownload();
            throw new ModelExecutionError("MODEL_RESULT_MISSING", videoDownloadPending);
        }
        if (requireLocal || !(lastError instanceof TypeError)) throw new ModelExecutionError("MODEL_RESULT_MISSING", "视频已生成，但下载未完成。请查询原任务补存，勿重新生成。");
        show?.("已生成 · 正在保存链接");
        return { external: { url: fallbackUrl ?? result.url, bytes: 0, mimeType: result.mimeType || "video/mp4" } };
    }
    throw new Error("视频接口没有返回可播放的视频");
}

function resolveVideoMode(mode: string | undefined, imageCount: number): "frames" | "reference" {
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (value === "auto") return null;
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value || "16:9");
    if (ratio === "auto") return null;
    return computeVideoSize(resolution || "720", ratio);
}

export function videoQuoteSpec(config: Pick<AiConfig,"videoSeconds"|"vquality">, catalog?: CatalogLabel) {
    const supported = catalog?.resolutions ?? [];
    const normalized = normalizeVideoResolution(config.vquality);
    const requested = config.vquality || normalized;
    const resolution = supported.length === 1 ? supported[0] : !supported.length ? normalized :
        supported.find(x => [requested.toLowerCase(), normalized.toLowerCase()].includes(x.toLowerCase())) || "";
    const seconds = catalog?.seconds?.length ? String(Number(config.videoSeconds || catalog.defaultSeconds)) : clampVideoSeconds(config.videoSeconds);
    return { seconds, resolution };
}

export function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

// 手动刷新、系统休眠唤醒、网络恢复只唤醒本次等待，仍由原循环复核渠道并串行查原单（0 重发新单）。
function delay(ms: number, signal?: AbortSignal, onWaiting?: VideoPollOptions["onWaiting"], interrupted = false) {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const offline = () => !!onWaiting && typeof navigator !== "undefined" && navigator.onLine === false;
        // navigator.onLine is a hint. A missed online event must not park the order forever.
        const timer = setTimeout(finish, ms);
        (timer as unknown as { unref?: () => void }).unref?.();
        let settled = false;
        const unsubscribeWake = subscribeRuntimeWake(() => finish());
        function resume() {
            if (typeof document === "undefined" || document.visibilityState === "visible") finish();
        }
        function finish() {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubscribeWake();
            signal?.removeEventListener("abort", finish);
            if (onWaiting && typeof window !== "undefined") {
                if (typeof document !== "undefined") document.removeEventListener("visibilitychange", resume);
                window.removeEventListener("focus", resume);
                window.removeEventListener("pageshow", resume);
                window.removeEventListener("online", finish);
                onWaiting(null, interrupted);
            }
            if (signal?.aborted) reject(signal.reason);
            else resolve();
        }
        signal?.addEventListener("abort", finish, { once: true });
        if (onWaiting && typeof window !== "undefined") {
            if (typeof document !== "undefined") document.addEventListener("visibilitychange", resume);
            window.addEventListener("focus", resume);
            window.addEventListener("pageshow", resume);
            window.addEventListener("online", finish);
            onWaiting(finish, interrupted || offline());
        }
    });
}
