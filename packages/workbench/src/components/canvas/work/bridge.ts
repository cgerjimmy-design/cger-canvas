import { blobToDataUrl } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { readImageBlob } from "@workbench/services/image-storage";
import type { Media } from "../shots/graph";

const host = (
    window as unknown as {
        webkit?: { messageHandlers?: { canvasSubscriptions?: { postMessage: (r: Record<string, unknown>) => Promise<unknown> } } };
    }
).webkit?.messageHandlers?.canvasSubscriptions;
export const hasHost = !!host;
export type Entry = { name: string; folder?: boolean; bytes: number; modified: number };
export type Listing = { root?: string; entries: Entry[] };
export type Catalog = {
    plan: string;
    models: { id: string; label: string; primary?: boolean; vision?: boolean; efforts?: string[]; defaultEffort?: string }[];
    windows: { minutes: number; remaining: number; reset?: number }[];
    blocked?: string;
};
export async function post<T>(project: string, op: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    if (!host) throw Error("请在本机 Mac 应用中打开。");
    const id = crypto.randomUUID();
    signal?.throwIfAborted();
    const stop = () => void host.postMessage({ id, op: "cancel" }).catch(() => {});
    signal?.addEventListener("abort", stop, { once: true });
    try {
        const result = await host.postMessage({ project, op, id, ...body });
        signal?.throwIfAborted();
        return result as T;
    } finally {
        signal?.removeEventListener("abort", stop);
    }
}
const types: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    heic: "image/heic",
    avif: "image/avif",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    m4v: "video/mp4",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    flac: "audio/flac",
    ogg: "audio/ogg",
    aac: "audio/aac",
};
export const mime = (name: string) => types[name.split(".").pop()!.toLowerCase()] || "text/plain";
export function decode(data: string) {
    return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}
export function content(m: Media, signal: AbortSignal) {
    return (m.kind === "image" ? readImageBlob : readMediaBlob)(m.storageKey, m.url, { signal });
}
export async function read(project: string, parts: string[], file: Entry, signal: AbortSignal) {
    const id = crypto.randomUUID(),
        body = { id, parts };
    try {
        signal.throwIfAborted();
        await post(project, "folderRead", { ...body, ...file });
        const blocks: BlobPart[] = [];
        let total = 0;
        while (total < file.bytes) {
            signal.throwIfAborted();
            const data = decode(await post<string>(project, "folderNext", body));
            if (!data.length || total + data.length > file.bytes) throw Error("文件已变化，请刷新。");
            blocks.push(data);
            total += data.length;
        }
        await post(project, "folderFinish", body);
        return new File(blocks, file.name, { type: mime(file.name) });
    } catch (e) {
        await post(project, "folderAbort", body).catch(() => {});
        throw e;
    }
}
export function originalExtension(blob: Blob) {
    const type = blob.type.split(";")[0].toLowerCase();
    const aliases: Record<string, string> = { "audio/x-wav": "wav", "audio/mp3": "mp3", "audio/x-m4a": "m4a", "audio/webm": "webm", "image/jpg": "jpg" };
    return type.startsWith("text/") ? "txt" : aliases[type] || Object.keys(types).find(k => types[k] === type);
}
export async function save(project: string, parts: string[], blob: Blob, signal: AbortSignal, expectedRoot?: string) {
    const ext = originalExtension(blob);
    if (!ext) throw Error("不支持保存这种素材格式。");
    const id = crypto.randomUUID(),
        body = { id, parts };
    const chunk = 1024 * 1024;
    try {
        await post(project, "folderWrite", { ...body, ext, bytes: blob.size, ...(expectedRoot && { expectedRoot }) });
        for (let i = 0; i < blob.size; i += chunk) {
            signal.throwIfAborted();
            const data = (await blobToDataUrl(blob.slice(i, i + chunk))).split(",")[1];
            await post(project, "folderPut", { ...body, data });
        }
        signal.throwIfAborted();
        return await post<string>(project, "folderFinish", body);
    } catch (e) {
        await post(project, "folderAbort", body).catch(() => {});
        throw e;
    }
}

export const clients = [
    ["codex", "ChatGPT · Codex", "https://chatgpt.com/codex"],
    ["claude", "Claude", "https://claude.com/download"],
    ["antigravity", "Antigravity", "https://antigravity.google/download"],
    ["doubao", "豆包", "https://www.doubao.com/download/desktop"],
    ["deepseek", "DeepSeek", "https://www.deepseek.com/zh/harness/"],
    ["minimax", "MiniMax Code", "https://code.minimax.io/about"],
] as const;

export const subscriptionNames = {
    codex: "ChatGPT · Codex",
    antigravity: "Antigravity",
    minimax: "MiniMax Code",
    doubao: "豆包",
};
export type SubscriptionClient = keyof typeof subscriptionNames;
export function isSubscription(id: string): id is SubscriptionClient {
    return Object.hasOwn(subscriptionNames, id);
}
