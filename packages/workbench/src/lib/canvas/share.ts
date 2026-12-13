import { bucketOrigin } from "@infinite-canvas/model-runtime/bucket-cors";
import { allowsViewer, bucketFetch, directBucket, probeViewer, viewerAddress } from "@workbench/services/bucket-transport";
import type { CanvasSessionSnapshot } from "./canvas-session";
import { readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { sensitive } from "@workbench/lib/agent/project-memory";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { useMacBucket, checkMacShare, macUpload } from "@workbench/services/mac-cos";
import { network } from "@workbench/services/network/runtime";
import template from "./share-viewer.html?raw";

export const shareEvent = "cger:canvas-share";
export type Options = { scope: "all" | "chain" | "selection"; text: boolean; prompt: boolean; params: boolean };
type Kind = "image" | "video" | "audio";
type Source = { kind: Kind; storageKey?: string; url?: string };
type Asset = { type: string; chunks: string[] };
type Progress = (message: string) => void;
export const viewer = viewerAddress;

function clean(s?: string) {
    if (!s) return "";
    return s
        .split(/\r?\n/)
        .map((line) =>
            sensitive(line)
                ? "〔已隐藏疑似私密信息〕"
                : line.replace(
                      /(?:https?:\/\/|file:\/\/|blob:|data:\w+\/|\/Users\/|\/Volumes\/|[a-z]:\\)[^\s，。；]+/gi,
                      "〔已隐藏链接或路径〕",
                  ),
        )
        .join("\n");
}

// Derive steps from dependencies, never from node IDs, screen order, or supposed timestamps.
export function planShare(graph: CanvasSessionSnapshot, title: string, opt: Options) {
    const { nodes, connections } = graph;
    const links = new Map<string, string[]>(),
        members = new Map<string, string[]>();
    for (const edge of connections) {
        const list = links.get(edge.toNodeId) ?? [];
        list.push(edge.fromNodeId);
        links.set(edge.toNodeId, list);
    }
    for (const n of nodes)
        if (n.metadata?.groupId) {
            const list = members.get(n.metadata.groupId) ?? [];
            list.push(n.id);
            members.set(n.metadata.groupId, list);
        }
    const ids = new Set(opt.scope === "all" ? nodes.map((n) => n.id) : graph.selection.nodeIds);
    for (const id of ids) {
        for (const child of members.get(id) ?? []) ids.add(child);
        if (opt.scope === "chain") for (const from of links.get(id) ?? []) ids.add(from);
    }
    const chosen = nodes.filter((n) => ids.has(n.id));
    const index = new Map(chosen.map((n, i) => [n.id, i]));
    const sources: Source[] = [],
        media = new Map<string, number>();
    function asset(s: Source) {
        const id = JSON.stringify([s.kind, s.storageKey || s.url]);
        if (!media.has(id)) {
            media.set(id, sources.length);
            sources.push(s);
        }
        return media.get(id)!;
    }
    const items = chosen.map((n) => {
        const m = n.metadata ?? {},
            kind = n.type,
            output: number[] = [],
            refs: number[] = [];
        if (kind === "image" || kind === "video" || kind === "audio") {
            const primary = kind === "image" ? (m.images?.find((i) => i.id === m.primaryImageId) ?? m.images?.[0]) : undefined;
            const storageKey = primary?.storageKey || (!primary ? m.storageKey : undefined),
                url = primary?.content || (!primary ? m.content : undefined);
            if (storageKey || url) output.push(asset({ kind, storageKey, url }));
        }
        for (const r of m.references ?? [])
            refs.push(asset({ kind: r.kind, ...("storageKey" in r ? { storageKey: r.storageKey } : { url: r.url }) }));
        const text =
            kind === "text" && opt.text
                ? clean(m.texts?.find((t) => t.id === m.primaryTextId)?.content ?? m.content ?? m.texts?.[0]?.content)
                : "";
        const params = opt.params
            ? [
                  ["模型", m.model?.split("::").pop()],
                  ["尺寸", m.size],
                  ["质量", m.quality],
                  ["清晰度", m.vquality],
                  ["时长（秒）", m.seconds],
                  ["生成模式", m.videoMode],
                  ["配音", m.audioVoice],
                  ["音频格式", m.audioFormat],
              ].flatMap(([k, v]) => (v ? [[k, clean(v)]] : []))
            : [];
        return {
            kind: ["text", "image", "audio", "video", "group"].includes(kind) ? kind : "other",
            title: clean(n.title),
            x: n.position.x,
            y: n.position.y,
            w: n.width,
            h: n.height,
            text,
            prompt: opt.prompt ? clean(m.prompt || m.composerContent) : "",
            params,
            output,
            refs,
            group: m.groupId ? index.get(m.groupId) : undefined,
        };
    });
    const edges = connections.flatMap((e) => {
        const a = index.get(e.fromNodeId),
            b = index.get(e.toNodeId);
        return a === undefined || b === undefined ? [] : [[a, b]];
    });
    const incoming = items.map(() => 0),
        next = items.map(() => [] as number[]);
    const connect = (a: number, b: number) => {
        incoming[b]++;
        next[a].push(b);
    };
    for (const [a, b] of edges) connect(a, b);
    items.forEach((n, i) => {
        if (n.group !== undefined) connect(i, n.group);
    });
    const queue = items.flatMap((_, i) => (incoming[i] ? [] : [i]));
    for (const i of queue) for (const j of next[i]) if (!--incoming[j]) queue.push(j);
    const cycle = queue.length !== items.length;
    if (cycle)
        incoming.forEach((v, i) => {
            if (v) queue.push(i);
        });
    const steps = queue.filter((i) => items[i].kind !== "group");
    return { sources, page: { version: 1, title: clean(title), items, edges, steps, cycle } };
}
type Plan = ReturnType<typeof planShare>;
const chunkSize = 6 * 1024 * 1024;
function to64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(Error("未能读取素材。"));
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.readAsDataURL(blob);
    });
}
async function read(source: Source, signal: AbortSignal) {
    const { kind, url } = source;
    const key = source.storageKey || storedAssetFromUrl(url || "")?.key;
    if (!key && !/^(?:https:|blob:|data:(image|video|audio)\/)/i.test(url || "")) throw Error("请先将外部素材保存到画布。");
    const blob = await (kind === "image" ? readImageBlob : readMediaBlob)(key, url, { signal });
    const type = blob.type.split(";")[0].toLowerCase();
    if (
        !blob.size ||
        !type.startsWith(kind + "/") ||
        !/^(image\/(png|jpeg|webp|gif|avif|bmp|heic)|audio\/(mpeg|wav|ogg|aac|flac|webm|mp4|x-m4a|x-wav|opus)|video\/(mp4|webm|quicktime|ogg|x-m4v))$/.test(
            type,
        )
    )
        throw Error("素材格式无法预览。");
    return { blob, type };
}
async function collect(plan: Plan, signal: AbortSignal, progress: Progress) {
    const files = [];
    for (const [i, source] of plan.sources.entries()) {
        signal.throwIfAborted();
        progress("读取素材 " + (i + 1) + " / " + plan.sources.length);
        try {
            files.push(await read(source, signal));
        } catch {
            signal.throwIfAborted();
            const name = plan.page.items.find((n) => n.output.includes(i) || n.refs.includes(i))?.title || "未命名节点";
            throw Error("「" + name + "」的素材缺失、无法读取或格式不支持。请重新导入，或仅分享其他节点。");
        }
    }
    return files;
}
export async function offlinePage(plan: Plan, signal: AbortSignal, progress: Progress) {
    const files = await collect(plan, signal, progress);
    const [start, end] = template.replace("connect-src https:", "connect-src 'none'").split("<!--CGER_DATA-->");
    const parts: BlobPart[] = [start],
        assets: Asset[] = [];
    for (const [i, { blob, type }] of files.entries()) {
        progress("打包素材 " + (i + 1) + " / " + files.length);
        const chunks: string[] = [];
        for (let p = 0; p < blob.size; p += chunkSize) {
            signal.throwIfAborted();
            const id = "asset-" + i + "-" + chunks.length;
            parts.push('<script type="application/octet-stream" id="' + id + '">', await to64(blob.slice(p, p + chunkSize)), "</script>");
            chunks.push(id);
        }
        assets.push({ type, chunks });
    }
    signal.throwIfAborted();
    parts.push(
        '<script id="snapshot" type="application/json">',
        JSON.stringify({ ...plan.page, assets }).replace(/</g, "\\u003c"),
        "</script>",
        end,
    );
    return new Blob(parts, { type: "text/html;charset=utf-8" });
}

function url64(s: string) {
    const bytes = new TextEncoder().encode(s);
    return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}
export async function shareLink(plan: Plan, signal: AbortSignal, progress: Progress) {
    await workspaceConfigWrites.flush();
    const cfg = { ...useWorkspaceConfigStore.getState().objectStorage };
    const native = useMacBucket();
    if (!native && (!cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey))
        throw Error("请先在「配置 → 对象存储」填写并测试自己的桶，或直接保存离线文件。");
    if (!native && (!cfg.endpoint?.startsWith("https://") || (!cfg.signedRead && !cfg.publicBaseUrl?.startsWith("https://"))))
        throw Error("分享需要 HTTPS 上传和读取地址，请检查对象存储配置。");
    const shareId = crypto.randomUUID();
    if (native) {
        progress("正在检查查看页读取权限…");
        if (!(await checkMacShare(signal)))
            throw Error("请在腾讯云 COS 的跨域设置中允许查看页 GET 读取，来源见「链接与存储设置」。未上传素材。");
    } else {
        const origin = bucketOrigin(cfg);
        if (origin && directBucket(origin) && (cfg.signedRead || new URL(cfg.publicBaseUrl).origin === origin)) {
            progress("正在检查查看页读取权限…");
            const allowed = await probeViewer(origin, signal).catch(() => false);
            signal.throwIfAborted();
            if (!allowed) throw Error("查看页跨域检查未通过，未上传素材。请在「对象存储」点「一键配置跨域」后重试。");
        }
    }
    cfg.prefix = [cfg.prefix ?? "references", "canvas-shares", shareId].filter(Boolean).join("/");
    const files = await collect(plan, signal, progress);
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    async function publish(data: ArrayBuffer, tag: string) {
        signal.throwIfAborted();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(tag) }, key, data);
        const body = new Blob([iv, encrypted], { type: "application/octet-stream" });
        if (native) return macUpload(body, signal, false, { id: shareId, manifest: tag === "manifest" });
        const url = await uploadPublicMedia(body, cfg, async () => body, network.url, signal, bucketFetch);
        if (!url.startsWith("https://")) throw Error("读地址不支持 HTTPS。");
        return url;
    }
    const assets: Asset[] = [];
    try {
        for (const [i, { blob, type }] of files.entries()) {
            const chunks: string[] = [];
            for (let p = 0; p < blob.size; p += chunkSize) {
                progress("加密上传 " + (i + 1) + " / " + files.length + " · " + Math.floor((100 * p) / blob.size) + "%");
                chunks.push(await publish(await blob.slice(p, p + chunkSize).arrayBuffer(), i + ":" + chunks.length));
            }
            assets.push({ type, chunks });
        }
        progress("核对分享清单…");
        const data = new TextEncoder().encode(JSON.stringify({ ...plan.page, assets }));
        const address = await publish(data.buffer, "manifest");
        // The native host reads back and compares the encrypted manifest using the viewer's Origin.
        if (!native) {
            const answer = await bucketFetch(network.url(address), {
                signal,
                credentials: "omit",
                redirect: "error",
                cache: "no-store",
                referrerPolicy: "no-referrer",
            }, true);
            if (directBucket(network.url(address)) && !allowsViewer(answer)) throw Error("cors");
            if (!answer.ok) throw Error("read");
            const received = new Uint8Array(await answer.arrayBuffer());
            const decoded = new Uint8Array(
                await crypto.subtle.decrypt(
                    { name: "AES-GCM", iv: received.subarray(0, 12), additionalData: new TextEncoder().encode("manifest") },
                    key,
                    received.subarray(12),
                ),
            );
            if (decoded.length !== data.length || !decoded.every((byte, i) => byte === data[i])) throw Error("read");
        }
        const secret = await crypto.subtle.exportKey("jwk", key);
        signal.throwIfAborted();
        return viewer + "#v1." + secret.k + "." + url64(address);
    } catch {
        signal.throwIfAborted();
        if (native) throw Error("分享未完成。请检查本机桶的上传权限及查看页的跨域读取设置。");
        throw Error("分享未完成。请在对象存储点击「一键配置跨域」并测试上传和回读。使用独立域名时也需配置该域名。");
    }
}
