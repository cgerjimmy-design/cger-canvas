import { chunkBase64 } from "./mac-cos";

type Bridge = { postMessage: (message: Record<string, unknown>) => Promise<unknown> };
const bridge = (globalThis as typeof globalThis & { webkit?: { messageHandlers?: { canvasBucket?: Bridge } } }).webkit?.messageHandlers?.canvasBucket;
export const desktopBucket = !!bridge;
export const viewerOrigin = "https://cgerjimmy-design.github.io";
export const viewerAddress = viewerOrigin + "/cger-canvas/";
const vendor = /^[a-z0-9-]+\.(?:cos\.[a-z0-9-]+\.myqcloud\.com|oss-[a-z0-9-]+\.aliyuncs\.com)$/;

export function directBucket(url: string) {
    if (!desktopBucket) return false;
    const target = new URL(url, typeof location !== "undefined" ? location.href : "https://localhost");
    return vendor.test(target.hostname) && target.protocol === "https:" && !target.port && !target.hash;
}

export async function probeViewer(origin: string, signal: AbortSignal) {
    const url = origin + "/cger-cors-check-" + crypto.randomUUID();
    return allowsViewer(await bucketFetch(url, { method: "OPTIONS", signal }, true));
}

// File-based clients have no stable web origin. Only the signed request crosses
// the native bridge. The vendor SecretKey stays in the editor.
export async function bucketFetch(url: string, init: RequestInit, viewer = false): Promise<Response> {
    if (!bridge || !directBucket(url)) return fetch(url, init);
    const { signal, method = "GET" } = init;
    signal?.throwIfAborted();
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body;
    if (body && !(body instanceof Blob || body instanceof ArrayBuffer || typeof body === "string")) throw Error("INVALID_BODY");
    const blob = body instanceof Blob ? body : new Blob(body ? [body] : []);
    const id = crypto.randomUUID();
    const send = (op: string, data = {}) => bridge.postMessage({ op, id, ...data });
    try {
        if (method === "PUT") {
            await send("begin", { size: blob.size });
            const step = 1024 * 1024;
            for (let offset = 0; offset < blob.size; offset += step) {
                signal?.throwIfAborted();
                const data = await chunkBase64(blob.slice(offset, offset + step));
                await send("chunk", { offset, data });
            }
        }
        signal?.throwIfAborted();
        const reply = await send("send", { url, method, headers, viewer }) as { status: number; data: string; origin: string };
        signal?.throwIfAborted();
        const raw = Uint8Array.from(atob(reply.data), c => c.charCodeAt(0));
        return new Response(raw.length ? raw : null, { status: reply.status, headers: { "access-control-allow-origin": reply.origin } });
    } catch {
        if (method === "PUT") await send("cancel").catch(() => {});
        signal?.throwIfAborted();
        throw Error("STORAGE_NETWORK");
    }
}

export function allowsViewer(response: Response) {
    const allowed = response.headers.get("access-control-allow-origin");
    return response.ok && (allowed === viewerOrigin || allowed === "*");
}
