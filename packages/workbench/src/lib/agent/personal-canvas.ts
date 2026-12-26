import { readerFor } from "./canvas-read-index";
import type { MediaTransfer } from "./personal-transfer";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { catalog, type BatchRead } from "@infinite-canvas/shared/canvas/tools/personal";
import { compactCanvasState, nextCanvasX, readCanvasNodes, summarizeCanvasChanges } from "@infinite-canvas/shared/canvas/tools/tools";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { createProject, renameProject } from "../canvas/project-actions";
import { prepareCanvasAgentOps, type CanvasAgentSnapshot } from "../canvas/canvas-agent-ops";
import type { CanvasSession } from "../canvas/canvas-session";
import { audioMetadata, imageMetadata, videoMetadata } from "../canvas/canvas-node-factory";
import { fitNodeSize } from "../canvas/canvas-node-size";
import { uploadImage, readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob, uploadMediaFile } from "@workbench/services/file-storage";
import { runSiteTool, readViewImage } from "./agent-site-tools";
import { handleRun, models, checkGraph } from "./personal-runs";

type Args = Record<string, any>; // Validated at both ends against personal.ts.
const transferring = new Set<string>();
type Receipt = { status: string; projectId?: string; viewVersion?: string; commandId: string; [key: string]: unknown };
type RecordEntry = { hash: string; receipt: Receipt; ops?: CanvasAgentOp[]; attempt?: string };
const journal = localforage.createInstance({ name: "cger-personal-mcp", storeName: "commands", driver: localforage.INDEXEDDB });
const epochs = new WeakMap<CanvasSession, string>();
const active = () => useAgentStore.getState().canvasContext?.session;
const projects = () => useCanvasStore.getState().projects;
function version(s: CanvasSession) {
    if (!epochs.has(s)) epochs.set(s, nanoid());
    return epochs.get(s) + ":" + s.getSnapshot().revision;
}
function snapshot(s: CanvasSession): CanvasAgentSnapshot {
    const v = s.getSnapshot();
    return {
        projectId: s.projectId,
        title: projects().find((p) => p.id === s.projectId)?.title ?? "",
        nodes: v.nodes,
        connections: v.connections,
        selectedNodeIds: v.selection.nodeIds,
        viewport: v.viewport,
    };
}
async function navigate(id: string | null, guard: () => void) {
    if (id !== null && !projects().some((p) => p.id === id)) throw Error("PROJECT_NOT_FOUND");
    const previous = active();
    if (previous?.hasActivePreview()) throw Error("CANVAS_BUSY");
    await previous?.flush();
    guard();
    if (active() !== previous) throw Error("STALE_VIEW");
    if (previous?.hasActivePreview()) throw Error("CANVAS_BUSY");
    location.hash = id ? "/canvas/" + encodeURIComponent(id) : "/canvas";
    // React publishes the live session through the agent store. Subscribe before
    // checking it so switching projects costs no extra 50 ms polling interval.
    return new Promise<{ projectId: string | null; viewVersion?: string }>((resolve, reject) => {
        const timeout = setTimeout(() => {
            unsubscribe();
            reject(Error("PROJECT_SWITCH_UNCONFIRMED"));
        }, 6000);
        const check = () => {
            const s = active();
            if (id === null ? !!s : !s || s.projectId !== id || s.signal.aborted) return;
            clearTimeout(timeout);
            unsubscribe();
            try {
                guard();
                resolve(s ? { projectId: s.projectId, viewVersion: version(s) } : { projectId: null });
            } catch (err) { reject(err); }
        };
        const unsubscribe = useAgentStore.subscribe(check);
        check();
    });
}
function page<T>(items: T[], a: Args) {
    const start = a.offset ?? 0;
    const matches = a.keyword ? items.filter(i => JSON.stringify(i).toLowerCase().includes(a.keyword.toLowerCase())) : items;
    return { total: matches.length, items: matches.slice(start, start + (a.limit ?? 100)) };
}
async function fingerprint(value: unknown) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
function storyboard(a: Args, b: CanvasAgentSnapshot) {
    const ops: CanvasAgentOp[] = [];
    const x = a.origin?.x ?? nextCanvasX(b) + 60,
        ratio = a.ratio ?? "9:16";
    const w = ratio === "9:16" ? 162 : ratio === "16:9" ? 512 : 288;
    for (const [i, shot] of a.shots.entries()) {
        const y = (a.origin?.y ?? 80) + i * 432;
        const title = shot.title || "镜头 " + String(i + 1).padStart(2, "0");
        const text = nanoid(),
            img = nanoid(),
            video = nanoid();
        ops.push(
            {
                type: "add_node",
                id: text,
                nodeType: "text",
                title: title + " · 分镜",
                position: { x, y },
                width: 310,
                height: 288,
                metadata: { content: shot.text, status: "success" },
            },
            {
                type: "add_node",
                id: img,
                nodeType: "image",
                title: title + " · 画面",
                position: { x: x + 408, y },
                width: w,
                height: 288,
                metadata: { prompt: shot.imagePrompt || shot.text, size: ratio, count: 1, ...(a.imageModel && { model: a.imageModel }) },
            },
            {
                type: "add_node",
                id: video,
                nodeType: "video",
                title: title + " · 视频",
                position: { x: x + 506 + w, y },
                width: w,
                height: 288,
                metadata: {
                    prompt: shot.videoPrompt || shot.text,
                    size: ratio === "9:16" ? "720x1280" : ratio === "16:9" ? "1280x720" : "720x720",
                    seconds: String(shot.seconds ?? 6),
                    videoMode: "reference",
                    ...(a.videoModel && { model: a.videoModel }),
                },
            },
            { type: "connect_nodes", fromNodeId: text, toNodeId: img },
            { type: "connect_nodes", fromNodeId: img, toNodeId: video },
        );
        for (const ref of shot.references ?? []) ops.push({ type: "connect_nodes", fromNodeId: ref, toNodeId: img });
        ops.push({ type: "group_nodes", title, ids: [text, img, video] });
    }
    return ops;
}
function edits(name: string, a: Args, b: CanvasAgentSnapshot): CanvasAgentOp[] {
    const { projectId, commandId, expectedViewVersion, preview, ...fields } = a;
    switch (name) {
        case "canvas_graph_actions":
        case "canvas_preview":
            return a.ops;
        case "canvas_script_storyboard":
            return storyboard(a, b);
        case "canvas_script_content_save": {
            const metadata = { content: a.content, status: "success" as const };
            if (a.nodeId) return [{ type: "update_node", id: a.nodeId, patch: { ...(a.title && { title: a.title }), metadata } }];
            return [
                {
                    type: "add_node",
                    nodeType: "text",
                    title: a.title || "剧本",
                    metadata,
                    position: { x: nextCanvasX(b), y: 0 },
                    width: 400,
                    height: 450,
                },
            ];
        }
        case "canvas_group_update": {
            const out: CanvasAgentOp[] = [{ type: "set_group_members", groupId: a.groupId, nodeIds: a.nodeIds }];
            if (a.title) out.push({ type: "update_node", id: a.groupId, patch: { title: a.title } });
            return out;
        }
        case "canvas_group_move":
            return [{ type: "move_nodes", items: [{ id: a.groupId, ...a.position }] }];
        case "canvas_group_disband":
            return [{ type: "ungroup_nodes", ids: [a.groupId] }];
    }
    const mapping: Record<string, string> = {
        canvas_node_create: "add_node",
        canvas_node_update: "update_node",
        canvas_node_delete: "delete_node",
        canvas_edge_connect: "connect_nodes",
        canvas_edge_disconnect: "delete_connections",
        canvas_group_create: "group_nodes",
        canvas_move: "move_nodes",
    };
    if (!mapping[name]) throw Error("UNKNOWN_TOOL");
    return [{ type: mapping[name], ...fields } as CanvasAgentOp];
}
function normalize(ops: CanvasAgentOp[], b: CanvasAgentSnapshot) {
    if (ops.length > 200) throw Error("TOO_MANY_ACTIONS");
    // 只有写入正文时需要追踪节点类型，只有增删连线时需要追踪边。
    const types = ops.some(op => op.type === "update_node" && op.patch?.metadata?.content !== undefined)
        ? new Map(b.nodes.map(n => [n.id, n.type]))
        : new Map<string, CanvasAgentSnapshot["nodes"][number]["type"]>();
    // Keep both views in step as the batch deletes and reconnects edges.
    // No concatenated string keys: node identifiers may contain separators.
    const links = new Map<string, [string, string]>();
    const destinations = new Map<string, Set<string>>();
    function unlink(id: string) {
        const pair = links.get(id);
        if (!pair) return false;
        destinations.get(pair[0])?.delete(pair[1]);
        return links.delete(id);
    }
    function connect(id: string, from: string, to: string) {
        if (links.has(id)) unlink(id);
        links.set(id, [from, to]);
        let targets = destinations.get(from);
        if (!targets) destinations.set(from, targets = new Set());
        targets.add(to);
    }
    if (ops.some(op => op.type === "connect_nodes" || op.type === "delete_connections")) {
        for (const edge of b.connections) connect(edge.id, edge.fromNodeId, edge.toNodeId);
    }
    for (const op of ops) {
        if (op.type === "add_node" || op.type === "connect_nodes" || op.type === "group_nodes") op.id ??= nanoid();
        if (op.type === "add_node") types.set(op.id!, op.nodeType!);
        if (op.type === "add_node" || op.type === "update_node") {
            const m = op.type === "add_node" ? op.metadata : op.patch?.metadata;
            if (m?.content !== undefined && types.get(op.id!) !== "text") throw Error("CONTENT_TEXT_ONLY");
            if (m?.prompt !== undefined) m.composerContent = m.prompt;
        }
        if (op.type === "delete_node") {
            const removed = new Set(op.ids ?? (op.id ? [op.id] : []));
            for (const id of removed) types.delete(id);
            for (const [key, [from, to]] of links) {
                if (removed.has(from) || removed.has(to)) unlink(key);
            }
        }
        if (op.type === "delete_connections") for (const id of op.ids ?? []) if (!unlink(id)) throw Error("EDGE_NOT_FOUND");
        if (op.type === "connect_nodes") {
            if (op.fromNodeId === op.toNodeId || destinations.get(op.fromNodeId)?.has(op.toNodeId))
                throw Error("INVALID_CONNECTION");
            connect(op.id!, op.fromNodeId, op.toNodeId);
        }
    }
    return ops;
}
async function mediaOp(a: Args, blob: Blob, b: CanvasAgentSnapshot): Promise<CanvasAgentOp> {
    const type = blob.type.split("/")[0] as "image" | "video" | "audio";
    const item =
        type === "image"
            ? imageMetadata(await uploadImage(blob))
            : type === "video"
              ? videoMetadata(await uploadMediaFile(blob, type))
              : audioMetadata(await uploadMediaFile(blob, type));
    const size = item.naturalWidth && item.naturalHeight ? fitNodeSize(item.naturalWidth, item.naturalHeight) : {};
    return {
        type: "add_node",
        id: nanoid(),
        nodeType: type,
        title: a.title || a.filename,
        position: a.position ?? { x: nextCanvasX(b), y: 0 },
        ...size,
        metadata: item,
    };
}
async function mediaRead(name: string, a: Args, b: CanvasAgentSnapshot, transfer: MediaTransfer) {
    const n = b.nodes.find((n) => n.id === a.nodeId);
    if (!n) throw Error("NODE_NOT_FOUND");
    const key = n.metadata?.storageKey || n.metadata?.images?.find((i) => i.status === "success")?.storageKey;
    if (!key && name !== "canvas_media_status") throw Error("NO_LOCAL_MEDIA");
    const blob = key ? await (n.type === "image" ? readImageBlob : readMediaBlob)(key, undefined).catch(() => null) : null;
    const result = { nodeId: n.id, available: !!blob, bytes: blob?.size, mime: blob?.type };
    if (name === "canvas_media_status") return { result };
    if (!blob) throw Error("NO_LOCAL_MEDIA");
    if (name === "canvas_view_image") {
        if (n.type !== "image") throw Error("NOT_IMAGE");
        return { result, image: await readViewImage(key!) };
    }
    return { result: { ...result, outputFile: await transfer.save(blob) } };
}

export async function dispatch(name: string, a: Args, transfer: MediaTransfer, guard: () => void, allowed: () => void) {
    const s = active();
    if (name === "canvas_capabilities")
        return {
            result: {
                version: "1.0",
                activeProjectId: s?.projectId ?? null,
                toolCount: Object.keys(catalog).length,
                transport: "stdio",
                requiresGenerationConfirmation: true,
                batchReadLimit: 12,
                supportsEditDraft: true,
            },
        };
    if (name === "canvas_project_list")
        return {
            result: {
                activeProjectId: s?.projectId ?? null,
                ...page(
                    projects().map((p) => ({ projectId: p.id, title: p.title, nodeCount: p.nodes.length, updatedAt: p.updatedAt })),
                    a,
                ),
            },
        };
    if (name === "canvas_project_use") return { result: await navigate(a.projectId, guard) };
    if (name === "canvas_account" || name.startsWith("canvas_model_")) return { result: await models(name, a) };
    const id = (a.commandId ?? (name === "canvas_media_download" ? transfer.id : undefined)) as string;
    const prev = id ? await journal.getItem<RecordEntry>(id) : null;
    if (prev?.receipt.status === "transferring" && !transferring.has(id)) prev.receipt.status = "unknown";
    if (name === "canvas_command_get") return { result: prev?.receipt ?? { status: "not_found" } };
    const apply = name === "canvas_apply";
    const hash = id ? (apply ? (prev?.hash ?? "") : await fingerprint([name, a, transfer.info])) : "";
    if (apply && !prev) throw Error("PREVIEW_NOT_FOUND");
    if (prev) {
        if (hash !== prev.hash || (a.projectId && a.projectId !== prev.receipt.projectId)) throw Error("COMMAND_ID_CONFLICT");
        if (!apply || prev.receipt.status !== "preview") return { result: prev.receipt };
    }
    const remember = async (status: string, details: object, ops?: CanvasAgentOp[]) => {
        const receipt = { commandId: id, status, ...details };
        await journal.setItem(id, { hash, receipt, ...(ops ? { ops } : {}) });
        return { result: receipt };
    };
    // Only roll back our own provisional marker, and only before any side effect.
    // After starting a change, an unknown receipt must continue to block a replay.
    const begin = async (check: () => void, transferInfo?: { bytes?: number }) => {
        const status = transferInfo ? "transferring" : "unknown";
        const receipt = { commandId: id, status, projectId: a.projectId, ...transferInfo };
        const attempt = nanoid();
        await journal.setItem(id, { hash, receipt, attempt });
        try {
            check();
        } catch (error) {
            if (error instanceof Error && (error.message === "CANVAS_BUSY" || error.message === "STALE_VIEW")) {
                const pending = await journal.getItem<RecordEntry>(id);
                if (pending?.attempt === attempt) {
                    if (prev) await journal.setItem(id, prev);
                    else await journal.removeItem(id);
                }
            }
            throw error;
        }
        return { result: receipt };
    };
    if (name === "canvas_project_create") {
        const canCreate = () => {
            guard();
            if (s !== active() || s?.signal.aborted) throw Error("STALE_VIEW");
            if (s?.hasActivePreview()) throw Error("CANVAS_BUSY");
        };
        canCreate();
        await begin(canCreate);
        const projectId = await createProject(a.title);
        const created = await remember("created", { projectId });
        // Creation is durable. If the user started editing or switched projects,
        // leave the new canvas in the library without stealing focus.
        try {
            canCreate();
            return remember("applied", await navigate(projectId, guard));
        } catch (error) {
            if (error instanceof Error && (error.message === "CANVAS_BUSY" || error.message === "STALE_VIEW")) return created;
            throw error;
        }
    }
    if (!s || s.signal.aborted || s !== active() || (a.projectId && s.projectId !== a.projectId)) throw Error("PROJECT_CONTEXT_REQUIRED");
    const v = version(s);
    function current() {
        guard();
        if (
            !s ||
            s.signal.aborted ||
            active() !== s ||
            v !== version(s) ||
            (a.expectedViewVersion && a.expectedViewVersion !== v) ||
            (apply && prev?.receipt.viewVersion !== v)
        )
            throw Error("STALE_VIEW");
        if (s.hasActivePreview()) throw Error("CANVAS_BUSY");
    }
    if (!a.runRequestId) current();
    const b = snapshot(s),
        site = { canvasSnapshot: b, signal: s.signal };
    const finish = (details: object) => remember("applied", { ...details, projectId: s.projectId, viewVersion: version(s) });
    const result = (details: object) => ({ result: { ...details, projectId: s.projectId, viewVersion: v } });
    if (!a.runRequestId && a.groupId && !b.nodes.some((n) => n.id === a.groupId && n.type === "group")) throw Error("GROUP_NOT_FOUND");
    // Keep the same compact, whitelisted data as each existing read. No recursive
    // dispatch, network, storage, or interleaved mutation during a read batch.
    const readView = (kind: BatchRead["kind"], filter: Args) => {
        const index = readerFor(s, b);
        if (filter.groupId && !(index ? index.pick(new Set([filter.groupId])) : b.nodes).some(n => n.id === filter.groupId && n.type === "group"))
            throw Error("GROUP_NOT_FOUND");
        switch (kind) {
            case "query":
                return { ...compactCanvasState(b, filter, index), canUndo: s.getSnapshot().canUndo, canRedo: s.getSnapshot().canRedo };
            case "nodes":
                return readCanvasNodes(b, filter.ids, index);
            case "edges":
                return page(!filter.nodeId ? b.connections : index ? index.edges(new Set([filter.nodeId]))
                    : b.connections.filter(c => c.fromNodeId === filter.nodeId || c.toNodeId === filter.nodeId), filter);
            case "group":
                return readCanvasNodes(b, [filter.groupId, ...(index ? index.group(filter.groupId)
                    : b.nodes.filter(n => n.metadata?.groupId === filter.groupId)).map(n => n.id)], index);
            default: throw Error("UNKNOWN_READ");
        }
    };
    switch (name) {
        case "canvas_propose_edits": {
            const { storeDraft } = await import("@workbench/components/canvas/shots/production-edits");
            current();
            const draft = await storeDraft(s, a.changes, id, "AI", current);
            return remember("draft", { projectId: s.projectId, viewVersion: v, count: draft.changes.length,
                review: "分镜表 → 制作工作单 → AI 批改。须由用户核对应用，未改画布，未生成。" });
        }
        case "canvas_read_batch": {
            const results = [];
            let bytes = 0;
            for (const read of a.reads as BatchRead[]) {
                const item = result(readView(read.kind, read)).result;
                bytes += new TextEncoder().encode(JSON.stringify(item)).byteLength;
                if (bytes > 4 * 1024 * 1024) throw Error("BATCH_RESULT_TOO_LARGE");
                results.push(item);
            }
            return result({ results });
        }
        case "canvas_project_unuse":
            return { result: await navigate(null, guard) };
        case "canvas_project_update":
            await begin(current);
            await renameProject(s.projectId, a.title);
            return finish({ title: a.title });
        case "canvas_query":
        case "canvas_node_list":
            return result(readView("query", a));
        case "canvas_group_list":
            return result(
                page(
                    readCanvasNodes(
                        b,
                        b.nodes.filter((n) => n.type === "group").map((n) => n.id),
                    ).nodes,
                    a,
                ),
            );
        case "canvas_group_get":
            return result(readView("group", a));
        case "canvas_edge_list":
            return result(readView("edges", a));
        case "canvas_edge_get":
            return result({ edge: b.connections.find((c) => c.id === a.id) ?? null });
        case "canvas_script_content_get":
            return result({
                scripts: b.nodes
                    .filter((n) => n.type === "text" && (!a.nodeId || a.nodeId === n.id))
                    .map((n) => ({ id: n.id, title: n.title, content: n.metadata?.content })),
            });
        case "canvas_node_get":
            return result(readView("nodes", a));
        case "canvas_results":
        case "canvas_node_outputs":
            return result(
                readCanvasNodes(b, a.ids ?? (a.nodeId ? [a.nodeId] : b.nodes.filter((n) => n.metadata?.status === "success").map((n) => n.id))),
            );
        case "canvas_task_get":
            return result((await runSiteTool("generation_get_status", { scope: "canvas", nodeIds: a.nodeIds }, site)) as object);
        case "canvas_view_image":
        case "canvas_media_status":
            return mediaRead(name, a, b, transfer);
        case "canvas_media_upload":
        case "canvas_media_download": {
            const start = await begin(current, { bytes: transfer.info?.bytes });
            transferring.add(id);
            let committing = false;
            const check = () => {
                allowed();
                if (active() !== s || s.signal.aborted || (a.expectedViewVersion && version(s) !== v)) throw Error("STALE_VIEW");
            };
            const process = async () => {
                check();
                if (name === "canvas_media_download") {
                    const saved = await mediaRead(name, a, b, transfer);
                    return finish(saved.result);
                }
                const blob = await transfer.read(a.filename);
                check();
                const op = await mediaOp(a, blob, b);
                check();
                if (s.hasActivePreview()) throw Error("CANVAS_BUSY");
                const before = snapshot(s);
                const prepared = prepareCanvasAgentOps(before, [op]);
                const changes = summarizeCanvasChanges(before, prepared.snapshot, [op]);
                committing = true;
                s.transact(prepared.documentOps, {
                    source: { kind: "agent" },
                    selection: { nodeIds: prepared.snapshot.selectedNodeIds, connectionId: null },
                });
                await s.flush();
                return finish({ ...changes, bytes: blob.size });
            };
            void process()
                .catch((e) =>
                    remember(committing ? "unknown" : "failed", {
                        projectId: b.projectId,
                        error: e?.name === "QuotaExceededError" ? "STORAGE_QUOTA" : /^[A-Z_]+$/.test(e?.message) ? e.message : "TRANSFER_FAILED",
                    }),
                )
                .finally(() => transferring.delete(id))
                .catch(() => {});
            return start;
        }
        case "canvas_insert_media":
            await begin(current);
            return finish((await runSiteTool(name, a, site)) as object);
        case "canvas_list_references":
            return result({ items: await runSiteTool(name, a, site) });
        case "assets_list":
        case "prompts_search":
            return result((await runSiteTool(name, a, site)) as object);
        case "canvas_audit":
            return result(checkGraph(b));
        case "canvas_undo":
        case "canvas_redo":
            await begin(current);
            if (name === "canvas_undo" ? s.getSnapshot().canUndo : s.getSnapshot().canRedo) {
                if (name === "canvas_undo") s.undo({ kind: "agent" });
                else s.redo({ kind: "agent" });
                await s.flush();
                return finish({});
            }
            return remember("unchanged", { projectId: b.projectId, viewVersion: v });
    }
    if (!id) return result(await handleRun(name, a, s, b, current, allowed));
    const ops = apply ? prev!.ops! : normalize(edits(name, a, b), b);
    current();
    const prepared = prepareCanvasAgentOps(b, ops);
    const changes = summarizeCanvasChanges(b, prepared.snapshot, ops);
    if (
        !apply &&
        (name === "canvas_preview" ||
            a.preview ||
            (name === "canvas_script_storyboard" && a.preview !== false) ||
            ops.some((o) => o.type === "delete_node" || o.type === "delete_connections"))
    ) {
        return remember("preview", { ...changes, viewVersion: v }, ops);
    }
    await begin(current);
    s.transact(prepared.documentOps, {
        source: { kind: "agent" },
        selection: { nodeIds: prepared.snapshot.selectedNodeIds, connectionId: null },
        viewport: prepared.snapshot.viewport,
    });
    await s.flush();
    return finish(changes);
}
