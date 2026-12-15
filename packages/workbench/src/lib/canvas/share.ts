import { bucketOrigin } from "@infinite-canvas/model-runtime/bucket-cors";
import { allowsViewer, bucketFetch, directBucket, probeViewer, viewerAddress } from "@workbench/services/bucket-transport";
import type { CanvasGraph } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasSessionSnapshot } from "./canvas-session";
import { readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { sensitive } from "@workbench/lib/agent/project-memory";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { useMacBucket, checkMacShare, macUpload } from "@workbench/services/mac-cos";
import { network } from "@workbench/services/network/runtime";
import { shareViewerTemplate } from "./share-viewer-template";

export const shareEvent = "cger:canvas-share";
export type Options = { scope: "all" | "chain" | "selection"; text: boolean; prompt: boolean; params: boolean };
export type ShareInputGraph = Pick<CanvasGraph, "nodes" | "connections"> & {
    selection?: { nodeIds: readonly string[] };
};
type Kind = "image" | "video" | "audio";
type Source = { kind: Kind; storageKey?: string; url?: string };
type Asset = { type: string; chunks: string[]; remoteUrl?: string };
type Progress = (message: string) => void;
export const viewer = viewerAddress;

export const SHARE_MEDIA_MIME_PATTERN =
    /^(image\/(png|jpeg|webp|gif|avif|bmp|heic)|audio\/(mpeg|wav|ogg|aac|flac|webm|mp4|x-m4a|x-wav|opus)|video\/(mp4|webm|quicktime|ogg|x-m4v))$/;

const INLINE_CREDENTIAL_PATTERN =
    /(?:\b(?:sk|cger|rk|pk|ak|hf|gh[pousr]|github_pat)_[A-Za-z0-9_-]{8,}|\b(?:sk|cger)-[A-Za-z0-9_-]{8,}|\b(?:AKIA|ASIA)[0-9A-Z]{12,}|\b(?:AKID|LTAI)[A-Za-z0-9]{10,}|\bAIza[0-9A-Za-z_-]{20,}|-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$))/gi;

const INLINE_KV_SECRET_PATTERN =
    /(?:api[ _-]?key|access[ _-]?key(?:[ _-]?(?:id|secret))?|secret[ _-]?(?:access[ _-]?)?key|security[ _-]?token|x-amz-(?:credential|signature|security-token)|x-oss-(?:signature|security-token)|q-signature|password|passwd|authorization|bearer|token|cookie|密钥|密码|口令|令牌)\s*(?:为|是|[=：:]|\s)\s*["']?[^\s"'，。；,;)）]+["']?/gi;

const WINDOWS_SPACED_DIR_SEGMENT =
    "(?:Program Files(?: \\(x86\\))?|User Data|My Documents|Application Data|Local Settings|WindowsPowerShell)";

const INLINE_WINDOWS_PATH_PATTERN = new RegExp(
    `(?:\\\\\\\\(?:\\\\)?[A-Za-z0-9_.-]+(?:\\\\\\\\|\\\\)|[A-Za-z]:(?:\\\\\\\\|[\\\\/]))(?:${WINDOWS_SPACED_DIR_SEGMENT}(?:\\\\\\\\|[\\\\/])|Users(?:\\\\\\\\|[\\\\/])[^\\s"'<>，。；\\\\/]+(?: [A-Za-z0-9_.-]+)?(?:\\\\\\\\|[\\\\/])|[^\\s"'<>，。；）)]+(?:\\\\\\\\|[\\\\/]))*[^\\s"'<>，。；）)]*`,
    "gi",
);

const INLINE_URI_OR_PATH_PATTERN =
    /(?:(?:https?|wss?|file|ftp|s3|oss|cos):\/\/|blob:|data:\w+\/|\/(?:Users|Volumes|home|root|var|private|tmp|etc|opt|mnt)\/)[^\s"'<>，。；）)]+/gi;

export function sanitizeShareText(s?: string): string {
    if (!s) return "";
    return s
        .split(/\r\n?|\n/)
        .map((line) => {
            if (sensitive(line)) return "〔已隐藏疑似私密信息〕";
            return line
                .replace(INLINE_CREDENTIAL_PATTERN, "〔已隐藏疑似私密信息〕")
                .replace(INLINE_KV_SECRET_PATTERN, "〔已隐藏疑似私密信息〕")
                .replace(INLINE_URI_OR_PATH_PATTERN, "〔已隐藏链接或路径〕")
                .replace(INLINE_WINDOWS_PATH_PATTERN, "〔已隐藏链接或路径〕");
        })
        .join("\n");
}

/**
 * Safely serialize JSON for embedding inside an HTML `<script type="application/json">` block,
 * escaping `</script>`, `<!--`, `-->`, `&`, and U+2028/U+2029 JS line terminators.
 */
export function escapeInlineJsonForHtml(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

function finiteNumber(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// Derive steps from dependencies, never from node IDs, screen order, or supposed timestamps.
export function planShare(graph: ShareInputGraph | CanvasSessionSnapshot, title: string, opt: Options) {
    const { nodes, connections } = graph;
    const selectedIds = graph.selection?.nodeIds ?? [];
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
    const ids = new Set(opt.scope === "all" ? nodes.map((n) => n.id) : selectedIds);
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
                ? sanitizeShareText(m.texts?.find((t) => t.id === m.primaryTextId)?.content ?? m.content ?? m.texts?.[0]?.content)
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
              ].flatMap(([k, v]) => (v ? [[k, sanitizeShareText(String(v))]] : []))
            : [];
        return {
            kind: ["text", "image", "audio", "video", "group"].includes(kind) ? kind : "other",
            title: sanitizeShareText(n.title),
            x: finiteNumber(n.position?.x, 0),
            y: finiteNumber(n.position?.y, 0),
            w: Math.max(1, finiteNumber(n.width, 240)),
            h: Math.max(1, finiteNumber(n.height, 180)),
            text,
            prompt: opt.prompt ? sanitizeShareText((m.prompt || m.composerContent)?.replace(/@\[node:[^\]]+\]/g, "@引用素材")) : "",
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
    return { sources, page: { version: 1, title: sanitizeShareText(title), items, edges, steps, cycle } };
}
export type SharePlan = ReturnType<typeof planShare>;
type Plan = SharePlan;
const chunkSize = 6 * 1024 * 1024;

function normalizeMediaMime(rawType: string, kind: Kind, header?: Uint8Array): string {
    const cleaned = rawType.split(";")[0].trim().toLowerCase();
    const aliased =
        cleaned === "image/jpg"
            ? "image/jpeg"
            : cleaned === "audio/mp3"
              ? "audio/mpeg"
              : cleaned === "video/mov"
                ? "video/quicktime"
                : cleaned;
    if (SHARE_MEDIA_MIME_PATTERN.test(aliased) && aliased.startsWith(`${kind}/`)) return aliased;
    if (header && header.length >= 12) {
        if (kind === "image") {
            if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return "image/png";
            if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
            if (header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38) return "image/gif";
            if (header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) return "image/webp";
            if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) return "image/avif";
        } else if (kind === "video") {
            if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) return "video/mp4";
            if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return "video/webm";
            if (header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53) return "video/ogg";
        } else if (kind === "audio") {
            if (header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 && header[8] === 0x57 && header[9] === 0x41 && header[10] === 0x56 && header[11] === 0x45) return "audio/wav";
            if (header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) return "audio/mpeg";
            if (header[0] === 0xff && (header[1] & 0xe0) === 0xe0) return "audio/mpeg";
            if (header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53) return "audio/ogg";
            if (header[0] === 0x66 && header[1] === 0x4c && header[2] === 0x61 && header[3] === 0x43) return "audio/flac";
            if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) return "audio/mp4";
        }
    }
    return aliased;
}

function sanitizePublicCloudMediaUrl(rawUrl: string | undefined, kind: Kind): { remoteUrl: string; type: string } | null {
    if (!rawUrl) return null;
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) return null;
        if (!parsed.hostname.includes(".") || /(^|\.)(localhost|local|internal|lan|test)$|^\d+\.|^\[/i.test(parsed.hostname)) return null;
        // Reject signed/credentialed query strings so temporary tokens or AKs never leak into static HTML.
        for (const key of parsed.searchParams.keys()) {
            if (/(?:sign|token|secret|key|credential|auth|expires|policy|security)/i.test(key)) return null;
        }
        const ext = parsed.pathname.split(".").pop()?.toLowerCase() ?? "";
        const byExt: Record<string, string> = {
            png: "image/png",
            jpg: "image/jpeg",
            jpeg: "image/jpeg",
            webp: "image/webp",
            gif: "image/gif",
            avif: "image/avif",
            bmp: "image/bmp",
            mp4: kind === "audio" ? "audio/mp4" : "video/mp4",
            m4v: "video/x-m4v",
            webm: kind === "audio" ? "audio/webm" : "video/webm",
            mov: "video/quicktime",
            mp3: "audio/mpeg",
            wav: "audio/wav",
            ogg: kind === "video" ? "video/ogg" : "audio/ogg",
            aac: "audio/aac",
            flac: "audio/flac",
            m4a: "audio/x-m4a",
            opus: "audio/opus",
        };
        const defaultMime = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg";
        const type = byExt[ext]?.startsWith(`${kind}/`) ? byExt[ext] : defaultMime;
        return { remoteUrl: parsed.href, type };
    } catch {
        return null;
    }
}

async function to64(blob: Blob): Promise<string> {
    if (typeof FileReader !== "undefined") {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(Error("未能读取素材。"));
            reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
            reader.readAsDataURL(blob);
        });
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
}

async function read(source: Source, signal: AbortSignal) {
    const { kind, url } = source;
    const key = source.storageKey || storedAssetFromUrl(url || "")?.key;
    if (!key && !/^(?:https:|blob:|data:(image|video|audio)\/)/i.test(url || "")) throw Error("请先将外部素材保存到画布。");
    const blob = await (kind === "image" ? readImageBlob : readMediaBlob)(key, url, { signal });
    const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const type = normalizeMediaMime(blob.type, kind, header);
    if (!blob.size || !type.startsWith(kind + "/") || !SHARE_MEDIA_MIME_PATTERN.test(type)) {
        throw Error("素材格式无法预览。");
    }
    return { blob, type };
}

type CollectedMedia = { blob: Blob; type: string } | { remoteUrl: string; type: string };

async function collect(plan: Plan, signal: AbortSignal, progress: Progress, allowRemoteFallback = false): Promise<CollectedMedia[]> {
    const files: CollectedMedia[] = [];
    for (const [i, source] of plan.sources.entries()) {
        signal.throwIfAborted();
        progress("读取素材 " + (i + 1) + " / " + plan.sources.length);
        try {
            files.push(await read(source, signal));
        } catch {
            signal.throwIfAborted();
            const fallback = allowRemoteFallback && !source.storageKey ? sanitizePublicCloudMediaUrl(source.url, source.kind) : null;
            if (fallback) {
                files.push(fallback);
                continue;
            }
            const name = plan.page.items.find((n) => n.output.includes(i) || n.refs.includes(i))?.title || "未命名节点";
            throw Error("「" + name + "」的素材缺失、无法读取或格式不支持。请重新导入，或仅分享其他节点。");
        }
    }
    return files;
}

export function renderShareHtmlFromAssets(
    page: Plan["page"],
    embeddedAssets: ReadonlyArray<{ type: string; base64Chunks?: readonly string[]; remoteUrl?: string }>,
): string {
    const usesRemoteHttps = embeddedAssets.some((item) => Boolean(item.remoteUrl && (!item.base64Chunks || !item.base64Chunks.length)));
    let htmlTemplate = shareViewerTemplate.replace("connect-src https:", "connect-src 'none'");
    if (usesRemoteHttps) {
        htmlTemplate = htmlTemplate
            .replace("media-src blob:;", "media-src blob: https:;")
            .replace("img-src blob:;", "img-src blob: https:;");
    }
    const [start, end] = htmlTemplate.split("<!--CGER_DATA-->");
    const chunksOut: string[] = [start];
    const assets: Asset[] = [];
    embeddedAssets.forEach((entry, i) => {
        if (!SHARE_MEDIA_MIME_PATTERN.test(entry.type)) throw Error("素材格式无法预览。");
        if (entry.remoteUrl && (!entry.base64Chunks || !entry.base64Chunks.length)) {
            assets.push({ type: entry.type, chunks: [], remoteUrl: entry.remoteUrl });
            return;
        }
        const chunkIds: string[] = [];
        for (const payload of entry.base64Chunks ?? []) {
            if (!/^[A-Za-z0-9+/=]*$/.test(payload)) throw Error("素材编码校验失败。");
            const id = `asset-${i}-${chunkIds.length}`;
            chunksOut.push(`<script type="application/octet-stream" id="${id}">`, payload, "</script>");
            chunkIds.push(id);
        }
        assets.push({ type: entry.type, chunks: chunkIds });
    });
    chunksOut.push('<script id="snapshot" type="application/json">', escapeInlineJsonForHtml({ ...page, assets }), "</script>", end);
    return chunksOut.join("");
}

export async function offlinePage(plan: Plan, signal: AbortSignal, progress: Progress) {
    const files = await collect(plan, signal, progress, true);
    const usesRemoteHttps = files.some((item) => "remoteUrl" in item);
    let htmlTemplate = shareViewerTemplate.replace("connect-src https:", "connect-src 'none'");
    if (usesRemoteHttps) {
        htmlTemplate = htmlTemplate
            .replace("media-src blob:;", "media-src blob: https:;")
            .replace("img-src blob:;", "img-src blob: https:;");
    }
    const [start, end] = htmlTemplate.split("<!--CGER_DATA-->");
    const parts: BlobPart[] = [start],
        assets: Asset[] = [];
    for (const [i, item] of files.entries()) {
        progress("打包素材 " + (i + 1) + " / " + files.length);
        if ("remoteUrl" in item) {
            assets.push({ type: item.type, chunks: [], remoteUrl: item.remoteUrl });
            continue;
        }
        const { blob, type } = item;
        const chunks: string[] = [];
        for (let p = 0; p < blob.size; p += chunkSize) {
            signal.throwIfAborted();
            const id = "asset-" + i + "-" + chunks.length;
            const b64 = await to64(blob.slice(p, p + chunkSize));
            if (!/^[A-Za-z0-9+/=]*$/.test(b64)) throw Error("素材编码校验失败。");
            parts.push('<script type="application/octet-stream" id="' + id + '">', b64, "</script>");
            chunks.push(id);
        }
        assets.push({ type, chunks });
    }
    signal.throwIfAborted();
    parts.push('<script id="snapshot" type="application/json">', escapeInlineJsonForHtml({ ...plan.page, assets }), "</script>", end);
    return new Blob(parts, { type: "text/html;charset=utf-8" });
}

/**
 * Reusable pure sanitized static HTML builder for one-click cloud sharing or offline export.
 * Guarantees zero API keys, cloud AK/SK/tokens, or unescaped `</script>` sequences in the output HTML.
 */
export async function buildSanitizedShareHtml(
    graph: ShareInputGraph | CanvasSessionSnapshot,
    title: string,
    options: Partial<Options> & { signal?: AbortSignal; onProgress?: Progress } = {},
) {
    const signal = options.signal ?? new AbortController().signal;
    const progress: Progress = options.onProgress ?? (() => {});
    const resolvedOptions: Options = {
        scope: options.scope ?? "all",
        text: options.text ?? true,
        prompt: options.prompt ?? false,
        params: options.params ?? false,
    };
    const plan = planShare(graph, title, resolvedOptions);
    if (!plan.page.steps.length) throw Error("当前画布范围没有可分享的节点。");
    const blob = await offlinePage(plan, signal, progress);
    const html = await blob.text();
    signal.throwIfAborted();
    const safeBaseName = (plan.page.title || "CGER画布").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 64) || "CGER画布";
    return {
        blob,
        html,
        fileName: `${safeBaseName}-制作过程.html`,
        stepCount: plan.page.steps.length,
        mediaCount: plan.sources.length,
    };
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
    const files = (await collect(plan, signal, progress, false)) as Array<{ blob: Blob; type: string }>;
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
