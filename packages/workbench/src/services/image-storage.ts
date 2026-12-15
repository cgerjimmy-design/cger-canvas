import { network } from "@workbench/services/network/runtime";
import { getMediaFallbackUrl } from "@infinite-canvas/model-runtime/script";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { storage } from "@workbench/services/storage/runtime";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { nanoid } from "nanoid";
import { createImageThumbnail } from "@workbench/lib/image-thumbnail";
import { findPersistedAssetStorageKey } from "@workbench/stores/use-asset-store";

export type UploadedImage = {
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const previewUrls = new Map<string, string>();
const previewListeners = new Set<() => void>();
let previewRevision = 0;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_CDN_PRIMARY_TIMEOUT_MS = 18_000;
const IMAGE_REMOTE_LOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";
const IMAGE_TIMEOUT_ERROR = "ImageTimeoutError";

type ImageReadOptions = { signal?: AbortSignal; nodeId?: string; timeoutMs?: number };

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        throwIfAborted(signal);
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        (timer as unknown as { unref?: () => void }).unref?.();
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortReason(signal!));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function readImageBlob(storageKey: string | undefined, url: string | undefined, options?: ImageReadOptions): Promise<Blob> {
    throwIfAborted(options?.signal);
    if (!storageKey && !url) throw new PluginError("PLUGIN_NOT_FOUND");
    const retryDelays = [200, 500];
    let lastError: unknown;
    try {
        if (storageKey) {
            for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
                throwIfAborted(options?.signal);
                try {
                    const blob = await storage.images.getItem<Blob>(storageKey);
                    if (blob) return blob;
                } catch (err) {
                    throwIfAborted(options?.signal);
                    lastError = err;
                }
                if (attempt < retryDelays.length) await delayAbortable(retryDelays[attempt], options?.signal);
            }
            if (url) {
                const fetched = await fetchImageBlob(url, options).catch(() => null);
                if (fetched) return fetched;
            }
        } else if (url) {
            const fallbackUrl = getMediaFallbackUrl(url);
            const isLocalAssetUrl = Boolean(storedAssetFromUrl(url) || url.startsWith("/api/assets/"));
            const maxAttempts = isLocalAssetUrl ? retryDelays.length : fallbackUrl ? 0 : 1;
            for (let attempt = 0; attempt <= maxAttempts; attempt++) {
                throwIfAborted(options?.signal);
                try {
                    const blob = await fetchImageBlob(url, fallbackUrl ? { ...options, timeoutMs: options?.timeoutMs ?? IMAGE_CDN_PRIMARY_TIMEOUT_MS } : options);
                    if (blob) return blob;
                } catch (err) {
                    throwIfAborted(options?.signal);
                    lastError = err;
                }
                if (attempt < maxAttempts) await delayAbortable(retryDelays[attempt] ?? 300, options?.signal);
            }
            // 直连海外上游 CDN 因 CORS 或超时失败时，同次无缝切换 VPS fallbackUrl 兜底拉取
            if (fallbackUrl && fallbackUrl !== url) {
                throwIfAborted(options?.signal);
                try {
                    const viaFallback = await fetchImageBlob(fallbackUrl, options);
                    if (viaFallback) return viaFallback;
                } catch (err) {
                    throwIfAborted(options?.signal);
                    lastError = err;
                }
            }
            // 1 小时远端临时签名 URL 过期时，自动回退已持久化的本地资产库 storageKey
            const fallbackKey = findPersistedAssetStorageKey("image", { url, nodeId: options?.nodeId });
            if (fallbackKey) {
                const fallbackBlob = await storage.images.getItem<Blob>(fallbackKey).catch(() => null);
                if (fallbackBlob) return fallbackBlob;
            }
        }
    } finally {
        throwIfAborted(options?.signal);
    }
    if (lastError) throw lastError;
    throw new PluginError("PLUGIN_NOT_FOUND");
}

export async function resolveImageInput(input: string | Blob, options?: ImageReadOptions): Promise<{ blob: Blob } | { storageKey: string; url: string } | { external: UploadedImage }> {
    throwIfAborted(options?.signal);
    if (typeof input !== "string") return { blob: input };
    const asset = storedAssetFromUrl(input);
    if (asset?.collection === "images") return { storageKey: asset.key, url: input };
    const fallbackUrl = getMediaFallbackUrl(input);
    try {
        return {
            blob: await fetchImageBlob(
                input,
                fallbackUrl ? { ...options, timeoutMs: options?.timeoutMs ?? IMAGE_CDN_PRIMARY_TIMEOUT_MS } : options,
            ),
        };
    } catch (primaryError) {
        throwIfAborted(options?.signal);
        if (fallbackUrl && fallbackUrl !== input) {
            try {
                return { blob: await fetchImageBlob(fallbackUrl, options) };
            } catch (fallbackError) {
                throwIfAborted(options?.signal);
                if (isNamedError(fallbackError, IMAGE_RESPONSE_ERROR) || isNamedError(fallbackError, IMAGE_TIMEOUT_ERROR) || !/^https?:\/\//i.test(fallbackUrl)) {
                    throw fallbackError;
                }
                const fallbackMeta = await loadImageMeta(fallbackUrl, options, IMAGE_REMOTE_LOAD_TIMEOUT_MS);
                if (fallbackMeta) return { external: { url: fallbackUrl, width: fallbackMeta.width, height: fallbackMeta.height, bytes: 0, mimeType: "" } };
                throw fallbackError;
            }
        }
        if (isNamedError(primaryError, IMAGE_RESPONSE_ERROR) || isNamedError(primaryError, IMAGE_TIMEOUT_ERROR) || !/^https?:\/\//i.test(input)) throw primaryError;
        const meta = await loadImageMeta(input, options, IMAGE_REMOTE_LOAD_TIMEOUT_MS);
        if (!meta) throw primaryError;
        return { external: { url: input, width: meta.width, height: meta.height, bytes: 0, mimeType: "" } };
    }
}

/** 已保存的图片直接复用原键，其余内容写入新键并同时保存缩略图。 */
export async function uploadImage(input: string | Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    const result = await resolveImageInput(input, options);
    throwIfAborted(options?.signal);
    if ("external" in result) return result.external;
    const blob = "blob" in result ? result.blob : await readImageBlob(result.storageKey, undefined, options);
    const size = await imageBlobDimensions(blob, options?.signal);
    const storageKey = "storageKey" in result ? result.storageKey : await saveImageBlob(blob);
    return { url: URL.createObjectURL(blob), storageKey, width: size.width, height: size.height, bytes: blob.size, mimeType: blob.type.startsWith("image/") ? blob.type : "" };
}

/** 图片原件写入新键后不再覆盖；缩略图按同键保存。 */
export async function saveImageBlob(blob: Blob) {
    const storageKey = `image:${nanoid()}`;
    await storage.images.setItem(storageKey, blob);
    // A thumbnail is a cache. The saved original is enough to commit the node.
    void preparePreview(storageKey, blob);
    return storageKey;
}

export async function imageBlobDimensions(blob: Blob, signal?: AbortSignal) {
    const url = URL.createObjectURL(blob);
    try {
        const meta = await loadImageMeta(url, { signal });
        if (!meta) throw new Error("读取图片失败");
        return meta;
    } finally { URL.revokeObjectURL(url); }
}

export async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    const timeoutMs = options?.timeoutMs ?? IMAGE_DOWNLOAD_TIMEOUT_MS;
    const timer = globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
        const response = await fetch(network.url(url), { signal: controller.signal });
        if (!response.ok) throw namedError(IMAGE_RESPONSE_ERROR);
        const blob = await response.blob();
        if (!blob.size || /^(text\/|application\/(json|xml))/i.test(blob.type)) throw namedError(IMAGE_RESPONSE_ERROR);
        return blob;
    } catch (error) {
        if (timedOut) throw namedError(IMAGE_TIMEOUT_ERROR);
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    } finally {
        globalThis.clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
    }
}

function loadImageMeta(url: string, options?: ImageReadOptions, timeoutMs = IMAGE_DECODE_TIMEOUT_MS) {
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            reject(abortReason(options!.signal!));
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string) {
    const error = new Error("读取图片失败");
    error.name = name;
    return error;
}

function isNamedError(error: unknown, name: string) {
    return error instanceof Error && error.name === name;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export async function getImageBlob(storageKey: string) {
    return storage.images.getItem<Blob>(storageKey);
}

export function previewUrlFor(storageKey?: string) {
    return storageKey ? previewUrls.get(storageKey) : undefined;
}

export function primeImagePreview(storageKey: string, preview: Blob) {
    if (!storageKey || previewUrls.has(storageKey)) return previewUrls.get(storageKey);
    const url = URL.createObjectURL(preview);
    previewUrls.set(storageKey, url);
    previewRevision += 1;
    previewListeners.forEach((listener) => listener());
    return url;
}

// 缩略图加载完成时通知展示界面。
export function subscribeImagePreviews(listener: () => void) {
    previewListeners.add(listener);
    return () => { previewListeners.delete(listener); };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

export function readImagePreview(storageKey: string) {
    return storage.previews.getItem<Blob>(storageKey);
}

const building = new Map<string, Promise<Blob | undefined>>();

function preparePreview(key: string, original?: Blob) {
    const inFlight = building.get(key);
    if (inFlight) return inFlight;
    const build = async () => {
        if (!original) {
            const saved = await storage.previews.getItem<Blob>(key).catch(() => null);
            if (saved) return saved;
            original = await storage.images.getItem<Blob>(key) ?? undefined;
        }
        if (!original) return undefined;
        const thumbnail = await createImageThumbnail(original);
        if (thumbnail) void storage.previews.setItem(key, thumbnail).catch(error => console.error("[images] thumbnail", error));
        return thumbnail;
    };
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), IMAGE_DECODE_TIMEOUT_MS); });
    const pending = Promise.race([build(), deadline]).catch(() => undefined).finally(() => {
        clearTimeout(timer);
        building.delete(key);
    });
    building.set(key, pending);
    return pending;
}

/** 预览无法创建时直接读原件，原图不会作为缩略图再次写入磁盘。 */
export async function loadImagePreview(storageKey?: string) {
    if (!storageKey) return undefined;
    const cached = previewUrls.get(storageKey);
    if (cached) return cached;
    const preview = await preparePreview(storageKey) ?? await storage.images.getItem<Blob>(storageKey).catch(() => null);
    if (!preview) return undefined;
    const url = previewUrls.get(storageKey) ?? URL.createObjectURL(preview);
    previewUrls.set(storageKey, url);
    previewRevision += 1;
    previewListeners.forEach((listener) => listener());
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {
    throwIfAborted(options?.signal);
    const url = image.dataUrl || image.url;
    if (!image.storageKey && url?.startsWith("data:")) return url;
    const blob = await readImageBlob(image.storageKey, url, options);
    const dataUrl = await blobToDataUrl(blob);
    throwIfAborted(options?.signal);
    return dataUrl;
}

export function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}
