import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { sha256 } from "@infinite-canvas/shared/utils/sha256";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { storage } from "@workbench/services/storage/runtime";
import { readImageBlob, saveImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob, uploadMediaFile } from "@workbench/services/file-storage";
import { findGroupModel, useConfigStore } from "@workbench/stores/use-config-store";
import { isCgerUrl, cgerBase } from "@workbench/lib/model-utils";
import { hasHost, originalExtension, post, save, type Listing } from "./bridge";

const dirs = { image: "04-生成图片", video: "05-生成视频", audio: "06-音频", text: "01-剧本" };
type Kind = keyof typeof dirs;
type Item = { kind: Kind; storageKey?: string; text?: string; mime?: string };
type Receipt = { root: string; name: string; bytes: number };
type RecordItem = Item & { copies?: Receipt[] };
type External = { kind: Exclude<Kind, "text">; nodeId: string; url: string; model?: string };
type Directory = FileSystemDirectoryHandle & { queryPermission(options: { mode: string }): Promise<PermissionState> };
type Folder = { root: string; web?: Directory };
export type SaveStatus = { root: string; total: number; copied: number; failed: number; remote: number; busy: boolean; message: string };
export const initialStatus: SaveStatus = { root: "", total: 0, copied: 0, failed: 0, remote: 0, busy: true, message: "" };
const folderKey = (id: string) => "cger:output-dir:" + id;
const picker = (window as unknown as { showDirectoryPicker?: (o: object) => Promise<Directory> }).showDirectoryPicker;
export const canPick = !!(hasHost || picker);
const changed = new EventTarget();
const queues = new Map<string, Promise<void>>();

function serial<T>(project: string, run: () => Promise<T>) {
    const task = (queues.get(project) || Promise.resolve()).then(run);
    const barrier = task.then(() => {}, () => {});
    queues.set(project, barrier);
    void barrier.then(() => { if (queues.get(project) === barrier) queues.delete(project); });
    return task;
}

export async function changeFolder(project: string, forget = false) {
    // Keep binding changes outside active writes. Browser pickers need the original user gesture.
    const dir = !hasHost && !forget && picker ? await picker({ mode: "readwrite" }) : null;
    return serial(project, async () => {
        if (hasHost) {
            if (!await post(project, forget ? "folderForget" : "folderPick")) return false;
        } else if (forget) await storage.preferences.removeItem(folderKey(project));
        else if (dir) {
            const prev = await storage.preferences.getItem<Folder>(folderKey(project));
            if (!prev?.web || !await dir.isSameEntry(prev.web)) {
                await storage.preferences.setItem(folderKey(project), { root: crypto.randomUUID(), web: dir });
            }
        } else return false;
        changed.dispatchEvent(new CustomEvent(project));
        return true;
    });
}

async function target(project: string): Promise<Folder | null> {
    if (!hasHost) return storage.preferences.getItem<Folder>(folderKey(project));
    const { root } = await post<Listing>(project, "folderList", { parts: [] });
    return root ? { root } : null;
}

async function write(project: string, folder: Folder, item: Item, blob: Blob) {
    const dir = dirs[item.kind];
    if (!blob.size) throw Error();
    const raw = !originalExtension(blob) && item.mime ? blob.slice(0, blob.size, item.mime) : blob;
    if (!raw.type.startsWith(item.kind + "/")) throw Error();
    const ext = originalExtension(raw);
    if (!ext) throw Error();
    if (!folder.web) {
        const name = await save(project, [dir], raw, new AbortController().signal, folder.root);
        if (!name) throw Error();
        return name;
    }
    const child = await folder.web.getDirectoryHandle(dir, { create: true });
    const name = "CGER-" + crypto.randomUUID() + "." + ext;
    try { await child.getFileHandle(name); throw Error(); }
    catch (e) { if (!(e instanceof DOMException && e.name === "NotFoundError")) throw e; }
    const file = await child.getFileHandle(name, { create: true });
    const out = await file.createWritable();
    try { await out.write(raw); await out.close(); }
    catch (e) { await out.abort().catch(() => {}); throw e; }
    if ((await file.getFile()).size !== raw.size) throw Error();
    return name;
}

function collect(nodes: CanvasNodeData[]) {
    const items: Item[] = [];
    const links = new Map<string, External>();
    for (const { id, type, metadata: m } of nodes) {
        if (!m || !(m.cgerOutput || m.generationType || m.model || m.googleMusic || m.prompt !== undefined || m.texts?.length)) continue;
        const kind = m.mediaKind || type;
        if (kind === "text") {
            for (const t of m.texts || []) if (t.status === "success" && t.content) items.push({ kind: "text", text: t.content });
            if (m.status === "success" && m.content) items.push({ kind: "text", text: m.content });
        } else if (kind === "video" || kind === "image" || kind === "audio") {
            const add = (s: { storageKey?: string; content?: string; mimeType?: string }) => {
                if (s.storageKey) items.push({ kind: kind as Kind, storageKey: s.storageKey, mime: s.mimeType && s.mimeType.startsWith(kind + "/") ? s.mimeType : undefined });
                else if (s.content && /^https:\/\//.test(s.content)) links.set(JSON.stringify([id, s.content]),
                    { url: s.content, kind: kind as External["kind"], nodeId: id, model: m.model });
            };
            if (m.status === "success" || m.storageKey || (!m.status && m.content)) add(m);
            for (const image of m.images || []) if (image.status === "success") add(image);
        }
    }
    return { items, links };
}

function cgerLink(url: string) {
    const parsed = new URL(url);
    return isCgerUrl(parsed.origin) && !parsed.username && !parsed.password &&
        /^\/media\/(job_[a-f0-9]{32})\/[0-9]{10}\/[a-f0-9]{64}\.(mp4|img)$/.exec(parsed.pathname);
}

// Rehydrate signed links left behind by older clients. Never send a Key to a media host.
async function restore(session: CanvasSession, link: External, manual: boolean) {
    const { kind, url, nodeId, model } = link;
    const match = cgerLink(url);
    if (!match && !manual) return;
    let source = url;
    const { signal } = session;
    const route = model && findGroupModel(useConfigStore.getState().config, model);
    if (match && route && isCgerUrl(route.channel.baseUrl) && route.group.apiKey && Number(new URL(url).pathname.split("/")[3]) <= Date.now() / 1000) {
        const endpoint = kind === "video" ? "/videos/" : "/images/";
        const res = await fetch(cgerBase + endpoint + match[1], { signal, redirect: "error", credentials: "omit", cache: "no-store",
            headers: { Authorization: "Bearer " + route.group.apiKey.trim() } });
        if (!res.ok) throw Error();
        const state = await res.json();
        source = state.url || state.data?.[0]?.url;
        const refreshed = source && cgerLink(source);
        if (!refreshed || refreshed[1] !== match[1]) throw Error();
    }
    const blob = await (kind === "image" ? readImageBlob : readMediaBlob)(undefined, source, { signal });
    if (!blob.size || !(blob.type.startsWith(kind + "/") || blob.type === "application/octet-stream")) throw Error();
    if (kind === "image") await createImageBitmap(blob).then(img => img.close());
    const storageKey = kind === "image" ? await saveImageBlob(blob) : (await uploadMediaFile(blob, "file", signal)).storageKey;
    signal.throwIfAborted();
    const props = { bytes: blob.size, storageKey, ...(blob.type.startsWith(kind + "/") && { mimeType: blob.type }) };
    session.updateDocument(doc => ({ ...doc, nodes: doc.nodes.map(n => {
        const m = n.metadata;
        if (n.id !== nodeId || (m?.mediaKind || n.type) !== kind || !m || m.status !== "success") return n;
        const primary = !m.storageKey && m.content === url;
        if (!primary && !m.images?.some(i => !i.storageKey && i.content === url)) return n;
        return { ...n, metadata: { ...m, ...(primary && { ...props, content: undefined }),
            images: m.images?.map(i => !i.storageKey && i.content === url ? { ...i, ...props, content: "" } : i) } };
    }) }), { source: { kind: "system", id: "local-original" }, history: false });
    await session.flush();
}

// A scoped manual recovery never posts a generation or silently changes a route.
export async function recoverOriginal(session: CanvasSession, nodeId: string) {
    const target = session.getSnapshot().nodes.find(n => n.id === nodeId);
    const url = target?.metadata?.content;
    if (!target || target.type !== "video" || target.metadata?.status !== "success" ||
        target.metadata.storageKey || !url || !/^https:\/\//.test(url)) throw Error("NO_RECOVERABLE_LINK");
    if (new URL(url).username || new URL(url).password) throw Error("INVALID_LINK");
    await restore(session, { url, kind: "video", nodeId, model: target.metadata.model }, true);
    session.signal.throwIfAborted();
    if (!session.getSnapshot().nodes.find(n => n.id === nodeId)?.metadata?.storageKey) throw Error("FILE_NOT_SAVED");
    await session.flush();
}

export function rememberText(project: string, text: string) {
    if (text) changed.dispatchEvent(new CustomEvent(project, { detail: text }));
}

export function watchOriginals(session: CanvasSession, notify: (state: SaveStatus) => void) {
    const project = session.projectId;
    const index = "cger:originals:" + project;
    const seen = new Map<string, CanvasNodeData["metadata"]>();
    let revision = 0;
    const attempted = new Set<string>();
    const pending = new Set<string>();
    let running = true;
    function refresh(verify = true, manual = false, text?: string) {
        if (!running || session.signal.aborted) return;
        const nodes = session.getSnapshot().nodes;
        const changedNodes = verify ? nodes : nodes.filter(n => seen.get(n.id) !== n.metadata);
        for (const node of changedNodes) seen.set(node.id, node.metadata);
        if (seen.size > nodes.length) {
            const ids = new Set(nodes.map(n => n.id));
            for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
        }
        const batch = collect(changedNodes);
        if (text) batch.items.push({ kind: "text", text });
        if (!verify && !batch.items.length && !batch.links.size) return;
        const ticket = ++revision;
        const status = { ...initialStatus };
        const update = () => { if (running && revision === ticket) notify({ ...status }); };
        update();
        void serial(project, async () => {
            const store = storage.preferences;
            const records = new Map(await store.getItem<[string, RecordItem][]>(index) || []);
            const additions = new Set<string>();
            for (const item of batch.items) {
                const id = item.kind + ":" + (item.storageKey || await sha256(new TextEncoder().encode(item.text).buffer));
                if (!records.has(id)) { records.set(id, item); additions.add(id); }
            }
            const persist = () => store.setItem(index, [...records]);
            if (additions.size) await persist();
            status.total = records.size;
            const folder = await target(project);
            if (folder) {
                status.root = folder.web?.name || folder.root;
                if (folder.web && await folder.web.queryPermission({ mode: "readwrite" }) !== "granted")
                    throw Error("permission");
                const listings = new Map<string, Map<string, number>>();
                for (const [id, item] of records) {
                    const previous = item.copies?.find(c => c.root === folder.root);
                    const dir = dirs[item.kind];
                    try {
                        if (previous) {
                            let exists = true;
                            if (verify && folder.web) {
                                try {
                                    const sub = await folder.web.getDirectoryHandle(dir);
                                    exists = (await (await sub.getFileHandle(previous.name)).getFile()).size === previous.bytes;
                                } catch (error) {
                                    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
                                    exists = false;
                                }
                            } else if (verify) {
                                if (!listings.has(dir)) {
                                    const list = await post<Listing>(project, "folderList", { parts: [dir] });
                                    if (list.root !== folder.root) throw Error();
                                    listings.set(dir, new Map(list.entries.map(e => [e.name, e.bytes])));
                                }
                                exists = listings.get(dir)!.get(previous.name) === previous.bytes;
                            }
                            if (exists) { status.copied++; continue; }
                        } else if (!verify && !additions.has(id)) { status.failed++; continue; }
                        const blob = item.kind === "text" ? new Blob([item.text!], { type: "text/plain" })
                            : await (item.kind === "image" ? readImageBlob : readMediaBlob)(item.storageKey, undefined);
                        const name = await write(project, folder, item, blob);
                        item.copies = [...(item.copies || []).filter(c => c.root !== folder.root), { root: folder.root, name, bytes: blob.size }];
                        await persist();
                        status.copied++;
                    } catch { status.failed++; }
                }
            }
            if (status.failed) status.message = "部分原件未写入项目文件夹，请检查空间、权限和外接盘后补存。";
        }).catch(e => {
            status.message = e?.message === "permission" ? "请重新选择文件夹，允许浏览器写入。" : "无法核实本机保存，请检查磁盘和文件夹权限。";
        }).finally(async () => {
            if (!running || session.signal.aborted) return;
            const links = collect(session.getSnapshot().nodes).links;
            status.remote = links.size;
            update();
            for (const [id, link] of links) {
                if (pending.has(id) || (attempted.has(id) && !manual)) continue;
                pending.add(id);
                attempted.add(id);
                await restore(session, link, manual).catch(() => {}).finally(() => pending.delete(id));
                if (!running || session.signal.aborted) return;
            }
            status.remote = collect(session.getSnapshot().nodes).links.size;
            status.busy = false;
            update();
        });
    }
    const stop = session.on("document.committed", () => refresh(false));
    const onChange = (event: Event) => refresh(true, false, (event as CustomEvent<string>).detail || undefined);
    const online = () => { attempted.clear(); refresh(); };
    changed.addEventListener(project, onChange);
    window.addEventListener("online", online);
    refresh();
    return { retry: () => refresh(true, true), close() {
        running = false;
        stop();
        changed.removeEventListener(project, onChange);
        window.removeEventListener("online", online);
    } };
}
