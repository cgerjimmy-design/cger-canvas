// Optional, user-specific Mac host. Ordinary browser builds keep the S3 adapter.
type CosBridge = { postMessage: (data: Record<string, unknown>) => Promise<unknown> };
const host = globalThis as typeof globalThis & { canvasCOSHost?: string; canvasCOSPrefix?: string; webkit?: { messageHandlers?: { canvasCOS?: CosBridge } } };
const bridge = host.webkit?.messageHandlers?.canvasCOS;
export const macBucketHost = bridge && host.canvasCOSHost;
export const macPrefix = host.canvasCOSPrefix || "CGER";
const preference = "cger-canvas:use-own-bucket";
export const useMacBucket = () => Boolean(macBucketHost && localStorage.getItem(preference) !== "yes");

export function chooseMacBucket(enabled: boolean) {
    if (macBucketHost) localStorage.setItem(preference, enabled ? "no" : "yes");
}

const chunkBase64 = (chunk: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(chunk);
});

export async function macUpload(blob: Blob, signal?: AbortSignal, verify = false) {
    if (!bridge || !useMacBucket()) throw new Error("SCRIPT_STORAGE_REQUIRED");
    signal?.throwIfAborted();
    const id = await bridge.postMessage({ op: "start", type: blob.type.split(";")[0], size: blob.size });
    try {
        const step = 1024 * 1024;
        for (let i = 0; i < blob.size; i += step) {
            signal?.throwIfAborted();
            const data = await chunkBase64(blob.slice(i, i + step));
            await bridge.postMessage({ op: "chunk", id, data });
        }
        signal?.throwIfAborted();
        if (!useMacBucket()) throw new Error("SCRIPT_STORAGE_REQUIRED");
        const url = await bridge.postMessage({ op: "finish", id, verify });
        signal?.throwIfAborted();
        if (typeof url !== "string" || !url.startsWith("https://" + macBucketHost + "/" + macPrefix + "/")) throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
        return url;
    } catch (error) {
        await bridge.postMessage({ op: "cancel", id }).catch(() => {});
        signal?.throwIfAborted();
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED", { cause: error });
    }
}
