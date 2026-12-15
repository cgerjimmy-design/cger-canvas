import { network } from "@workbench/services/network/runtime";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { storage } from "@workbench/services/storage/runtime";
import { nanoid } from "nanoid";
import { getThumbnailDimensions } from "@workbench/lib/image-thumbnail";
import { primeImagePreview } from "@workbench/services/image-storage";
import { findPersistedAssetStorageKey } from "@workbench/stores/use-asset-store";


export type UploadedFile = { url?: string; storageKey?: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const store = storage.media;

/** 已保存的媒体直接复用原键，其余内容写入新键。 */
export async function uploadMediaFile(input: string | Blob, prefix = "file", signal?: AbortSignal): Promise<UploadedFile & { storageKey: string }> {
    signal?.throwIfAborted();
    const asset = typeof input === "string" ? storedAssetFromUrl(input) : undefined;
    let blob: Blob;
    if (typeof input === "string") {
        try { blob = await readMediaBlob(undefined, input, { signal }); }
        catch { signal?.throwIfAborted(); throw new ModelExecutionError("MODEL_RESULT_MISSING"); }
    } else blob = input;
    signal?.throwIfAborted();
    const existingKey = asset?.collection === "media" ? asset.key : undefined;
    const storageKey = existingKey || `${prefix}:${nanoid()}`;
    const { poster, ...meta } = await readMediaInfo(blob, signal);
    signal?.throwIfAborted();
    if (!existingKey) await store.setItem(storageKey, blob);
    // 视频封面与图片缩略图同库同键保存，并立即写入内存预览缓存通知画布，新成片上屏即刻显示首帧封面。
    if (poster) {
        primeImagePreview(storageKey, poster);
        await storage.previews.setItem(storageKey, poster).catch((error) => console.error("[media] poster", error));
    }
    return { storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
}

export async function mediaBlobMetadata(blob: Blob, signal?: AbortSignal): Promise<Pick<UploadedFile, "width" | "height" | "durationMs">> {
    const { poster: _poster, ...meta } = await readMediaInfo(blob, signal);
    return meta;
}

async function readMediaInfo(blob: Blob, signal?: AbortSignal): Promise<Pick<UploadedFile, "width" | "height" | "durationMs"> & { poster?: Blob }> {
    signal?.throwIfAborted();
    const read = blob.type.startsWith("video/") ? readVideoMeta : blob.type.startsWith("audio/") ? readAudioMeta : undefined;
    if (!read) return {};
    const url = URL.createObjectURL(blob);
    try { return await read(url, signal); }
    finally { URL.revokeObjectURL(url); }
}

// Bound silence, not total transfer time. Keep the stream in the browser's blob store.
async function downloadWithProgress(url: string, idleMs: number, signal?: AbortSignal) {
    const timeout = new AbortController();
    const running = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(() => timeout.abort(new DOMException("Download stalled", "TimeoutError")), idleMs);
    };
    reset();
    try {
        const response = await fetch(url, { signal: running, cache: "no-store" });
        if (!response.ok || !response.body) {
            timeout.abort();
            if ([400, 405, 422].includes(response.status)) throw new PluginError("PLUGIN_OPERATION_FAILED");
            throw new TypeError("Video unavailable");
        }
        const range = response.headers.get("content-range");
        const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                if (chunk.byteLength) reset();
                controller.enqueue(chunk);
            },
        }), { signal: running });
        const blob = await new Response(stream, { headers: response.headers }).blob();
        running.throwIfAborted();
        if (response.status === 206 && range !== "bytes 0-" + (blob.size - 1) + "/" + blob.size)
            throw new TypeError("Incomplete video");
        return blob;
    } finally {
        clearTimeout(timer!);
    }
}

function waitMediaRetry(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        (timer as unknown as { unref?: () => void }).unref?.();
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal!.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function readMediaBlob(storageKey: string | undefined, url: string | undefined, options?: { signal?: AbortSignal; idleMs?: number; nodeId?: string; kind?: "video" | "audio" }): Promise<Blob> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const retryDelays = [220, 550];
    try {
        if (storageKey) {
            let lastErr: unknown;
            for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
                signal?.throwIfAborted();
                try {
                    const blob = await store.getItem<Blob>(storageKey);
                    if (blob) return blob;
                } catch (err) {
                    signal?.throwIfAborted();
                    lastErr = err;
                }
                if (attempt < retryDelays.length) await waitMediaRetry(retryDelays[attempt], signal);
            }
            if (!url) {
                if (lastErr) throw lastErr;
                throw new PluginError("PLUGIN_NOT_FOUND");
            }
        }
        if (!url) throw new PluginError("PLUGIN_NOT_FOUND");
        if (options?.idleMs) return await downloadWithProgress(network.url(url), options.idleMs, signal);
        const isLocalAsset = Boolean(storedAssetFromUrl(url) || url.startsWith("/api/assets/"));
        const maxAttempts = isLocalAsset ? retryDelays.length : 1;
        let fetchError: unknown;
        for (let attempt = 0; attempt <= maxAttempts; attempt++) {
            signal?.throwIfAborted();
            try {
                const response = await fetch(network.url(url), { signal });
                signal?.throwIfAborted();
                if (response.ok) return await response.blob();
                fetchError = new PluginError("PLUGIN_OPERATION_FAILED");
            } catch (err) {
                signal?.throwIfAborted();
                fetchError = err;
            }
            if (attempt < maxAttempts) await waitMediaRetry(retryDelays[attempt] ?? 300, signal);
        }
        // 远端 1 小时临时签名 URL 失效时，自动回退已持久化的 useAssetStore 本地 storageKey
        const fallbackKey =
            (options?.kind ? findPersistedAssetStorageKey(options.kind, { url, nodeId: options.nodeId }) : undefined) ??
            findPersistedAssetStorageKey("video", { url, nodeId: options?.nodeId }) ??
            findPersistedAssetStorageKey("audio", { url, nodeId: options?.nodeId });
        if (fallbackKey) {
            const localBlob = await store.getItem<Blob>(fallbackKey).catch(() => null);
            if (localBlob) return localBlob;
        }
        throw fetchError ?? new PluginError("PLUGIN_OPERATION_FAILED");
    } finally { signal?.throwIfAborted(); }
}

function readVideoMeta(url: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return new Promise<{ width: number; height: number; durationMs?: number; poster?: Blob }>((resolve, reject) => {
        const video = document.createElement("video");
        let settled = false;
        const timer = setTimeout(() => done(), 10_000);
        const clear = () => {
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            video.onloadedmetadata = video.onseeked = video.onerror = null;
            video.removeAttribute("src");
            video.load();
        };
        const abort = () => { clear(); reject(signal!.reason); };
        const done = (poster?: Blob) => {
            if (settled) return;
            const meta = { width: video.videoWidth || 1280, height: video.videoHeight || 720, durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined };
            clear();
            resolve({ ...meta, poster });
        };
        // 跳过开头可能的黑帧，截取 0.1 秒处的画面作为封面；截取失败时只返回尺寸与时长。
        const capture = () => {
            try {
                const size = getThumbnailDimensions(video.videoWidth, video.videoHeight);
                const canvas = document.createElement("canvas");
                canvas.width = size.width;
                canvas.height = size.height;
                canvas.getContext("2d")!.drawImage(video, 0, 0, size.width, size.height);
                canvas.toBlob((poster) => done(poster || undefined), "image/webp", 0.86);
            } catch { done(); }
        };
        signal?.addEventListener("abort", abort, { once: true });
        video.muted = true;
        video.onloadedmetadata = () => {
            if (!video.videoWidth) return done();
            video.onseeked = capture;
            video.currentTime = Math.min(0.1, (video.duration || 0.2) / 2);
        };
        video.onerror = () => done();
        video.src = url;
    });
}

function readAudioMeta(url: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return new Promise<{ durationMs?: number }>((resolve, reject) => {
        const audio = document.createElement("audio");
        const timer = setTimeout(() => done(), 10_000);
        const clear = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            audio.onloadedmetadata = audio.onerror = null;
            audio.removeAttribute("src");
            audio.load();
        };
        const abort = () => { clear(); reject(signal!.reason); };
        const done = () => {
            const meta = { durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined };
            clear();
            resolve(meta);
        };
        signal?.addEventListener("abort", abort, { once: true });
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}
