import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { executeModel as runModel, type SavedCallScripts } from "@infinite-canvas/model-runtime/execute";
import { getMediaFallbackUrl, type ScriptHost } from "@infinite-canvas/model-runtime/script";
import { isPublicMediaUrl, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import { ModelExecutionError, videoStorageFull, type LocalModelRequest, type ModelAsset, type ModelSource } from "@infinite-canvas/shared/model-http";
import type { WorkspaceConfig } from "@infinite-canvas/shared/workspace-config";
import type { ModelCallUpstream } from "@infinite-canvas/shared/model-calls";
import type { FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";
import { findChannelGroup } from "./channels.js";

export type RemoteVideo = { upstreamId: string; channelFingerprint: string; call: LocalModelRequest["call"] };
type TaskOptions = { taskId?: string; remote?: RemoteVideo; reserveReceipt?: (receipt: RemoteVideo) => Promise<void>; onUpstream?: (entry: ModelCallUpstream) => void };
type DownloadCandidate = string | Blob | { source: string | Blob; fallbackUrl?: string };

const MEDIA_DOWNLOAD_STALL_MS = 40_000;
const PRIMARY_WITH_FALLBACK_STALL_MS = 18_000;
const MAX_MEDIA_BYTES = 1024 * 1024 * 1024; // 1 GiB

/** 视频在远端已生成完毕，但成片下载阶段发生超时/断流，可重查原单刷新签名链接自动补下。 */
export class VideoDownloadRetryableError extends Error {
    constructor(message = "Video download interrupted") {
        super(message);
        this.name = "VideoDownloadRetryableError";
    }
}

function isDiskFullError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOSPC" || code === "EDQUOT") return true;
    return "cause" in error ? isDiskFullError((error as { cause?: unknown }).cause) : false;
}

export function sniffMediaMime(bytes: Uint8Array, declaredMime: string, fallbackKind: "image" | "video" | "audio"): string {
    const clean = declaredMime.split(";")[0]?.trim().toLowerCase() ?? "";
    const isGeneric = !clean || clean === "application/octet-stream" || clean === "binary/octet-stream";

    if (bytes.byteLength >= 12) {
        if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
        if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
        if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
        const riff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
        if (riff && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
        if (riff && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return "audio/wav";
        if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
            const brand = Buffer.from(bytes.subarray(8, 12)).toString("ascii");
            if (brand === "avif" || brand === "avis") return "image/avif";
            if (brand === "qt  ") return "video/quicktime";
            if (brand === "M4A " || (fallbackKind === "audio" && isGeneric)) return "audio/mp4";
            return "video/mp4";
        }
        if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
            return fallbackKind === "audio" ? "audio/webm" : "video/webm";
        }
        if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "audio/ogg";
        if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return "audio/flac";
    }
    if (bytes.byteLength >= 3) {
        if ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && fallbackKind === "audio")) {
            return "audio/mpeg";
        }
    }
    if (!isGeneric) return clean;
    return fallbackKind === "video" ? "video/mp4" : fallbackKind === "audio" ? "audio/mpeg" : "image/png";
}

function looksLikeTextOrHtmlPayload(bytes: Uint8Array, mime: string): boolean {
    if (mime.includes("json") || (mime.startsWith("text/") && mime !== "image/svg+xml")) return true;
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 256))).toString("utf8").trimStart();
    if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|\{\s*"(?:error|code|status|message)"\s*:)/i.test(head)) return true;
    return false;
}

async function fetchRemoteBlobWithStallGuard(url: string, signal: AbortSignal, stallTimeoutMs = MEDIA_DOWNLOAD_STALL_MS): Promise<Blob> {
    signal.throwIfAborted();
    if (url.startsWith("data:")) {
        const comma = url.indexOf(",");
        if (comma > 5) {
            const header = url.slice(5, comma);
            const isBase64 = header.endsWith(";base64");
            const mime = (isBase64 ? header.slice(0, -7) : header) || "application/octet-stream";
            const payload = url.slice(comma + 1);
            const buf = isBase64 ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload), "utf8");
            return new Blob([buf], { type: mime });
        }
    }
    const controller = new AbortController();
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetStallTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            stalled = true;
            controller.abort(new Error("MEDIA_DOWNLOAD_STALLED"));
        }, stallTimeoutMs);
    };
    const onParentAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onParentAbort, { once: true });
    resetStallTimer();
    try {
        const response = await fetch(url, { signal: controller.signal });
        resetStallTimer();
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        const contentType = response.headers.get("content-type") ?? "";
        const declaredLength = Number(response.headers.get("content-length") ?? 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_MEDIA_BYTES) {
            throw new Error("MEDIA_TOO_LARGE");
        }
        if (!response.body) return new Blob([], { type: contentType });
        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                resetStallTimer();
                total += value.byteLength;
                if (total > MAX_MEDIA_BYTES) throw new Error("MEDIA_TOO_LARGE");
                chunks.push(Buffer.from(value));
            }
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
        return new Blob([Buffer.concat(chunks, total)], { type: contentType });
    } catch (error) {
        signal.throwIfAborted();
        if (stalled) throw new Error("MEDIA_DOWNLOAD_STALLED", { cause: error });
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onParentAbort);
    }
}

export async function executeModel(storage: FsStorage, request: LocalModelRequest, signal: AbortSignal, onText: (text: string) => void, { taskId, remote, reserveReceipt, onUpstream }: TaskOptions = {}): Promise<ModelAsset | ModelAsset[] | string | RemoteVideo | { pending: true }> {
    if (remote && (!taskId || !remote.channelFingerprint)) throw new ModelExecutionError("MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED");
    const { channel, group } = await findChannelGroup(storage, request.call.groupId);
    if (remote && remote.channelFingerprint !== await modelConnectionFingerprint(taskId!, channel, group)) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
    const model = group.models.find((item) => item.name === request.call.model);
    if (!model || !group.apiKey || !channel.baseUrl) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const capability = request.action === "video-query" ? "video" : request.action;
    if (model.capability !== capability || request.action !== "video-query" && model.scriptId !== request.call.scriptId) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const config = { ...request.call, baseUrl: channel.baseUrl, apiKey: group.apiKey, agentSettings: model.agentSettings };
    const workspace = await storage.read<WorkspaceConfig>("privateConfig", "workspace");
    const savedScripts = await storage.read<{ state: SavedCallScripts }>("scripts", "state");
    const toBlob = async (source: string | Blob) => {
        signal.throwIfAborted();
        if (source instanceof Blob) return source;
        if (source.startsWith("asset:")) {
            const url = new URL(source);
            if (!["images", "media"].includes(url.hostname)) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
            const asset = await storage.openAsset(url.hostname, decodeURIComponent(url.pathname.slice(1)));
            if (!asset) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
            try { return new Blob([await asset.handle.readFile({ signal })], { type: asset.mime }); }
            finally { await asset.handle.close(); }
        }
        try {
            return await fetchRemoteBlobWithStallGuard(source, signal);
        } catch {
            signal.throwIfAborted();
            throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        }
    };
    const toDataUrl = async (source: string | Blob) => {
        if (typeof source === "string" && source.startsWith("data:")) return source;
        const blob = await toBlob(source);
        return `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
    };
    const sourceUrl = (source: ModelSource) => {
        if ("collection" in source) return `asset://${source.collection}/${encodeURIComponent(source.key)}`;
        if (!["http:", "https:"].includes(new URL(source.url).protocol)) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return source.url;
    };
    const host: ScriptHost = {
        mapUrl: (url) => url, toBlob, toDataUrl,
        toPublicUrl: async (source) => {
            if (typeof source === "string" && isPublicMediaUrl(source)) return source;
            if (!workspace?.value) throw new ModelExecutionError("SCRIPT_STORAGE_REQUIRED");
            return uploadPublicMedia(source, workspace.value.objectStorage, toBlob, (url) => url, signal);
        },
    };
    const downloadValidMediaBytes = async (source: string | Blob, stallMs: number): Promise<{ bytes: Buffer; declaredMime: string }> => {
        const blob = source instanceof Blob ? source : await fetchRemoteBlobWithStallGuard(source, signal, stallMs);
        if (!blob.size) throw new Error("EMPTY_MEDIA_BODY");
        const bytes = Buffer.from(await blob.arrayBuffer());
        signal.throwIfAborted();
        if (looksLikeTextOrHtmlPayload(bytes, blob.type)) throw new Error("INVALID_MEDIA_PAYLOAD");
        return { bytes, declaredMime: blob.type };
    };
    const saveMedia = async (candidates: DownloadCandidate[], collection: ModelAsset["collection"], prefix: "image" | "video" | "audio", retryableVideoDownload = false): Promise<ModelAsset[]> => {
        signal.throwIfAborted();
        const files = candidates.map(() => ({ collection, key: `${prefix}:${randomUUID()}` }));
        const results = await Promise.allSettled(candidates.map(async (entry, index) => {
            const primary = entry instanceof Blob || typeof entry === "string" ? entry : entry.source;
            const explicitFallback = entry instanceof Blob || typeof entry === "string" ? undefined : entry.fallbackUrl;
            const fallbackUrl = explicitFallback ?? (typeof primary === "string" ? getMediaFallbackUrl(primary) : undefined);
            const canFallback = Boolean(fallbackUrl && typeof primary === "string" && fallbackUrl !== primary);

            let downloaded: { bytes: Buffer; declaredMime: string };
            try {
                downloaded = await downloadValidMediaBytes(primary, canFallback ? PRIMARY_WITH_FALLBACK_STALL_MS : MEDIA_DOWNLOAD_STALL_MS);
            } catch (primaryError) {
                signal.throwIfAborted();
                if (canFallback && fallbackUrl) {
                    logger.warn("直连上游 CDN 拉取媒体失败，自动无缝切换 fallback_url 代理兜底", { kind: prefix });
                    try {
                        downloaded = await downloadValidMediaBytes(fallbackUrl, MEDIA_DOWNLOAD_STALL_MS);
                    } catch (fallbackError) {
                        signal.throwIfAborted();
                        if (retryableVideoDownload) throw new VideoDownloadRetryableError(fallbackError instanceof Error ? fallbackError.message : String(fallbackError));
                        throw new ModelExecutionError("MODEL_RESULT_MISSING");
                    }
                } else {
                    if (retryableVideoDownload) throw new VideoDownloadRetryableError(primaryError instanceof Error ? primaryError.message : String(primaryError));
                    throw new ModelExecutionError("MODEL_RESULT_MISSING");
                }
            }

            const mimeType = sniffMediaMime(downloaded.bytes, downloaded.declaredMime, prefix);
            const file = files[index];
            try {
                await storage.saveAsset(collection, file.key, Readable.from(downloaded.bytes), mimeType, "models");
            } catch (error) {
                signal.throwIfAborted();
                if (isDiskFullError(error)) {
                    throw prefix === "video"
                        ? new ModelExecutionError("MODEL_TASK_PAUSED", videoStorageFull)
                        : new ModelExecutionError("MODEL_FAILED", "本机存储空间不足，请清理磁盘空间后重试。");
                }
                throw error;
            }
            return { ...file, mimeType };
        }));
        signal.throwIfAborted();
        return results.map((item) => {
            if (item.status === "rejected") throw item.reason;
            return item.value;
        });
    };
    const scripts = savedScripts?.value?.state ?? { scripts: [], removedBuiltinIds: [], pluginScripts: [] };
    // 文本只记录摘要，图片、音频与视频记录实际发给模型服务的请求。
    const run = { config, scripts, signal, onDelta: onText, onUpstream: request.action === "text" ? undefined : onUpstream };
    if (request.action === "video-query") {
        if (!remote) throw new ModelExecutionError("MODEL_TASK_MISSING");
        const state = await runModel({ ...run, action: "video-query", call: remote.call, taskId: remote.upstreamId }, host);
        if (state.status === "pending") return { pending: true } as const;
        if (state.status === "failed") throw new ModelExecutionError("MODEL_TASK_FAILED", state.message);
        const [file] = await saveMedia([{ source: state.result.blob || state.result.url!, fallbackUrl: state.result.fallbackUrl }], "media", "video", true);
        return file;
    }
    if (request.action === "video" && !taskId) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
    const inputs = async () => ({
        images: request.images?.map(sourceUrl), videos: request.videos?.map(sourceUrl), audios: request.audios?.map(sourceUrl),
        messages: await Promise.all((request.messages || []).map(async (message) => ({
            role: message.role,
            content: typeof message.content === "string" ? message.content : await Promise.all(message.content.map(async (part) => part.type === "text" ? part : { type: "image_url", image_url: { url: "collection" in part.image_url ? await toDataUrl(sourceUrl(part.image_url)) : sourceUrl(part.image_url) } })),
        }))),
    });
    const generation = { ...run, call: request.call, prompt: request.prompt, options: request.options, inputs };
    if (request.action === "image") return saveMedia(await runModel({ ...generation, action: "image" }, host), "images", "image");
    if (request.action === "text") return runModel({ ...generation, action: "text" }, host);
    if (request.action === "audio") {
        const [file] = await saveMedia([await runModel({ ...generation, action: "audio" }, host)], "media", "audio");
        return file;
    }
    // Persist the original lookup key before the only paid request. A restart only queries it.
    if (reserveReceipt && request.call.scriptId === "cger-video" &&
        request.call.script === builtinCallScripts.find(s => s.id === "cger-video")?.source) {
        const id = request.options?.cgerSubmissionId ?? randomUUID();
        if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
            throw new ModelExecutionError("MODEL_TASK_CONFLICT");
        generation.options = { ...generation.options, cgerSubmissionId: id };
        await reserveReceipt({ upstreamId: "receipt:" + id, channelFingerprint: await modelConnectionFingerprint(taskId!, channel, group), call: request.call });
        signal.throwIfAborted();
    }
    const video = await runModel({ ...generation, action: "video" }, host);
    if ("id" in video) return { upstreamId: video.id, channelFingerprint: await modelConnectionFingerprint(taskId!, channel, group), call: request.call } satisfies RemoteVideo;
    const [file] = await saveMedia([{ source: video.result.blob || video.result.url!, fallbackUrl: video.result.fallbackUrl }], "media", "video");
    return file;
}
