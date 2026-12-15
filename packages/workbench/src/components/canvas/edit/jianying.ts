// Synthetic template built from Jianying Local MCP's MIT schema. Never read another draft.
import localforage from "localforage";
import sample from "./template.json";
import type { Piece, Asset } from "./media";

type Row = Record<string, any>;
const uuid = () => crypto.randomUUID().toUpperCase();
const us = (s: number) => Math.round(s * 1000000);
const folder = "com.lveditor.draft";
const settings = localforage.createInstance({ name: "cger-editor", storeName: "export" });
type Mac = { postMessage(body: object): Promise<string> };
const host = (typeof window !== "undefined" ? window : {}) as unknown as {
    webkit?: { messageHandlers?: { canvasDraft?: Mac } };
    showDirectoryPicker?: (args: object) => Promise<FileSystemDirectoryHandle>;
};
type Destination = { root: string; dir: FileSystemDirectoryHandle };
let recent: Destination | null = null;
void settings
    .getItem<Destination>("target")
    .then((v) => {
        recent ??= v;
    })
    .catch(() => {});
export function makeDraft(pieces: Piece[], root: string, name: string, windows: boolean) {
    const [base, meta] = structuredClone(sample) as Row[];
    const first = pieces.find((p) => p.media.kind === "video")?.media;
    const path = root + "/" + name,
        id = uuid(),
        now = Date.now() * 1000;
    const files = new Map<string, { file: string; media: Asset; id: string }>();
    const materials: Record<string, Row[]> = Object.fromEntries(Object.keys(base.materials).map((k) => [k, []]));
    const tracks: Row[] = [],
        registry: Row[] = [];
    let total = 0,
        duration = 0;
    const video = { ...base.tracks[0], id: uuid(), segments: [] as Row[] };
    for (const p of pieces) {
        const isVideo = p.media.kind === "video",
            index = isVideo ? 0 : 1;
        const kind = isVideo ? "videos" : "audios",
            asset = p.media;
        if (!files.has(p.asset)) {
            const ext =
                (
                    {
                        "video/mp4": "mp4",
                        "video/quicktime": "mov",
                        "video/webm": "webm",
                        "audio/wav": "wav",
                        "audio/x-wav": "wav",
                        "audio/mpeg": "mp3",
                        "audio/ogg": "ogg",
                        "audio/aac": "aac",
                        "audio/mp4": "m4a",
                        "audio/flac": "flac",
                        "audio/webm": "webm",
                    } as Record<string, string>
                )[asset.blob.type.split(";")[0]] || (isVideo ? "mp4" : "wav");
            const file = "media-" + (files.size + 1) + "." + ext,
                material = uuid();
            const source = path + "/Resources/" + file;
            files.set(p.asset, { file, media: asset, id: material });
            total += asset.blob.size;
            const row = { ...base.materials[kind][0], id: material, path: source, duration: us(asset.duration) };
            if (isVideo)
                Object.assign(row, { material_id: material, material_name: asset.title, width: asset.width, height: asset.height });
            else row.name = asset.title;
            materials[kind].push(row);
            registry.push({
                ...meta.draft_materials[0].value[index],
                id: uuid(),
                file_Path: source,
                extra_info: file,
                width: asset.width,
                height: asset.height,
                duration: us(asset.duration),
                create_time: Math.floor(now / 1e6),
                import_time: Math.floor(now / 1e6),
                import_time_ms: Math.floor(now / 1000),
            });
        }
        const original = base.tracks[index].segments[0];
        const aux = original.extra_material_refs.map((ref: string) => {
            for (const key of Object.keys(materials)) {
                const item = base.materials[key].find((r: Row) => r.id === ref);
                if (item) {
                    const next = uuid();
                    materials[key].push({ ...item, id: next });
                    return next;
                }
            }
            throw Error("剪映片段引用缺失。");
        });
        const start = us(p.at),
            length = us(p.at + p.length) - start;
        const seg = {
            ...original,
            id: uuid(),
            material_id: files.get(p.asset)!.id,
            extra_material_refs: aux,
            volume: p.gain,
            last_nonzero_volume: p.gain || 1,
            source_timerange: { start: us(p.start), duration: length },
            target_timerange: { start, duration: length },
        };
        if (isVideo) video.segments.push(seg);
        else tracks.push({ ...base.tracks[1], id: uuid(), name: "A" + (tracks.length + 1), segments: [seg] });
        duration = Math.max(duration, start + length);
    }
    if (first) tracks.unshift(video);
    const platform = { ...base.platform, os: windows ? "windows" : "mac" };
    const content = {
        ...base,
        id,
        name,
        platform,
        last_modified_platform: platform,
        tracks,
        materials,
        duration,
        canvas_config: { ...base.canvas_config, width: first?.width || 1920, height: first?.height || 1080 },
    };
    const file = windows ? "draft_content.json" : "draft_info.json";
    meta.draft_materials[0].value = registry;
    Object.assign(meta, {
        draft_id: id,
        draft_name: name,
        draft_fold_path: path,
        draft_root_path: root,
        draft_json_file: path + "/" + file,
        tm_duration: duration,
        tm_draft_create: now,
        tm_draft_modified: now,
        draft_timeline_materials_size_: total,
        draft_timeline_materials_size: total,
    });
    return { file, content, meta, files: [...files.values()] };
}

export function normalizeJianyingDraftRoot(entered: string, expectedFolder = folder): string {
    const unquoted = entered.trim().replace(/^["']+|["']+$/g, "").trim();
    const isUnc = /^\\\\[^\\/]+\\[^\\/]+/.test(unquoted) || /^\/\/[^\\/]+\/[^\\/]+/.test(unquoted);
    const slashNormalized = unquoted.replaceAll("\\", "/").replace(/\/+$/, "");
    const root = isUnc ? "//" + slashNormalized.replace(/^\/+/, "") : slashNormalized.replace(/\/{2,}/g, "/");
    const validPrefix = /^(?:[A-Za-z]:\/|\/\/[^/]+\/[^/]+\/|\/)/.test(root);
    const isWindowsLike = /^(?:[A-Za-z]:\/|\/\/)/.test(root);
    const suffix = "/" + expectedFolder;
    const matchesFolder = isWindowsLike
        ? root.toLowerCase().endsWith(suffix.toLowerCase())
        : root.endsWith(suffix);
    const segments = root.split("/").filter(Boolean);
    if (!validPrefix || !matchesFolder || segments.includes("..")) {
        throw Error("请输入所选草稿目录的完整路径。");
    }
    return isWindowsLike ? root.slice(0, root.length - suffix.length) + suffix : root;
}

async function browserFolder(change: boolean) {
    if (!host.showDirectoryPicker) throw Error("请用桌面版 Chrome、Edge 或 CGER 桌面应用送剪映。");
    if (!change && recent) {
        const handle = recent.dir as FileSystemDirectoryHandle & { requestPermission: (o: object) => Promise<string> };
        try {
            if ((await handle.requestPermission({ mode: "readwrite" })) === "granted") return recent;
        } catch {
            /* A moved or revoked folder may be selected again. */
        }
    }
    const dir = await host.showDirectoryPicker({ mode: "readwrite", id: "cger-jianying" });
    if (dir.name.toLowerCase() !== folder.toLowerCase()) throw Error("请在剪映设置中查看草稿目录，选择其中的 com.lveditor.draft 文件夹。");
    const entered = window.prompt(
        "浏览器无法读取文件夹的完整路径。请粘贴刚才所选 com.lveditor.draft 文件夹的绝对路径，供剪映定位素材。",
        recent?.root || "",
    );
    if (!entered) throw new DOMException("已取消", "AbortError");
    const root = normalizeJianyingDraftRoot(entered);
    recent = { dir, root };
    await settings.setItem("target", recent).catch(() => {});
    return recent;
}

export async function sendToJianying(pieces: Piece[], change: boolean, signal: AbortSignal) {
    const mac = host.webkit?.messageHandlers?.canvasDraft;
    const name = "CGER-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + uuid().slice(0, 8);
    const dest = mac ? undefined : await browserFolder(change);
    const root = mac ? await mac.postMessage({ action: "begin", name, change }) : dest!.root;
    if (!root) throw new DOMException("已取消", "AbortError");
    try {
        const { files, meta, content, file } = makeDraft(pieces, root, name, /^(?:[a-z]:\/|\/\/)/i.test(root));
        let project: FileSystemDirectoryHandle | undefined;
        if (dest) {
            const existing = await dest.dir.getDirectoryHandle(name).catch((e) => {
                if (e.name !== "NotFoundError") throw e;
            });
            if (existing) throw Error("已存在同名草稿，请重试。");
            project = await dest.dir.getDirectoryHandle(name, { create: true });
        }
        const resources = await project?.getDirectoryHandle("Resources", { create: true });
        const write = async (filename: string, blob: Blob, media = false) => {
            signal.throwIfAborted();
            if (mac) {
                for (let at = 0; at < blob.size; at += 768 * 1024) {
                    signal.throwIfAborted();
                    const arr = new Uint8Array(await blob.slice(at, at + 768 * 1024).arrayBuffer());
                    let raw = "";
                    for (let i = 0; i < arr.length; i += 16384) raw += String.fromCharCode(...arr.subarray(i, i + 16384));
                    await mac.postMessage({ action: "write", name, filename, at, data: btoa(raw) });
                }
            } else {
                const f = await (media ? resources! : project!).getFileHandle(filename, { create: true });
                const writer = await f.createWritable();
                try {
                    await blob.stream().pipeTo(writer, { signal });
                } catch (e) {
                    await writer.abort().catch(() => {});
                    throw e;
                }
            }
        };
        for (const item of files) await write(item.file, item.media.blob, true);
        await write(file, new Blob([JSON.stringify(content)]));
        await write("draft_meta_info.json", new Blob([JSON.stringify(meta)]));
        signal.throwIfAborted();
        if (mac) await mac.postMessage({ action: "finish", name });
        return name;
    } catch (e) {
        if (mac) await mac.postMessage({ action: "abort", name }).catch(() => {});
        throw e;
    }
}
