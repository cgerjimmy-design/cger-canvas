import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { PluginError } from "@infinite-canvas/shared/plugins";

type Graph = Pick<CanvasSessionSnapshot, "projectId" | "nodes" | "connections">;

function members(graph: Graph, selected?: string) {
    const locked = new Set<string>();
    const nodes = new Map(graph.nodes.map(n => [n.id, n]));
    const incoming = new Map<string, string[]>();
    for (const c of graph.connections) {
        const ids = incoming.get(c.toNodeId) ?? [];
        ids.push(c.fromNodeId);
        incoming.set(c.toNodeId, ids);
    }
    const shot = (title: string) => /^镜头\s*(\d+)\s*·/.exec(title)?.[1];
    for (const video of graph.nodes) {
        if (selected ? video.id !== selected : video.metadata?.productionLock !== graph.projectId) continue;
        locked.add(video.id);
        if (!selected && video.metadata?.productionLockMembers) {
            for (const id of video.metadata.productionLockMembers) locked.add(id);
            continue;
        }
        if (video.type !== "video") continue;
        const original = nodes.get(video.metadata?.versionOf ?? "");
        const drama = (video.metadata?.drama ?? original?.metadata?.drama) as { image?: string; text?: string } | undefined;
        const number = shot(video.title);
        const group = video.metadata?.groupId;
        const linked = (id: string, kind: string, explicit?: string) => {
            const list = (incoming.get(id) ?? []).filter(source => nodes.get(source)?.type === kind);
            return list.find(source => source === explicit) ??
                list.find(source => group && nodes.get(source)?.metadata?.groupId === group) ??
                list.find(source => number && shot(nodes.get(source)!.title) === number) ?? list[0];
        };
        const image = linked(video.id, "image", drama?.image);
        const text = linked(image || video.id, "text", drama?.text);
        if (image) locked.add(image);
        if (text) locked.add(text);
    }
    return locked;
}

export function lockedIds(graph: Graph) {
    return members(graph);
}

export function isLocked(graph: Graph, id: string) {
    return lockedIds(graph).has(id);
}

export function setLocked(session: CanvasSession, id: string, locked: boolean) {
    const graph = session.getSnapshot();
    const node = graph.nodes.find(n => n.id === id);
    if (!node) throw Error("镜头已移除。");
    const ids = members(graph, id);
    if (locked && graph.nodes.some(n => {
        const m = n.metadata;
        return ids.has(n.id) && (m?.status === "loading" || m?.tasks?.length || m?.webVideoTask || m?.webVideoSubmissionId);
    })) throw Error("有任务正在处理，请先核对原单。");
    const metadata = { productionLock: locked ? graph.projectId : undefined, productionLockMembers: locked ? [...ids] : undefined };
    unlocking.set(session, id);
    try { session.transact([{ type: "update_node", id, metadata }], { source: { kind: "ui" } }); }
    finally { unlocking.delete(session); }
}

export function assertUnlocked(session: CanvasSession, id: string) {
    if (isLocked(session.getSnapshot(), id)) throw new PluginError("CANVAS_SHOT_LOCKED");
}


const unlocking = new WeakMap<CanvasSession, string>();
type Document = Pick<Graph, "nodes" | "connections">;

export function protectLocked(session: CanvasSession, before: Document, after: Document, system?: string, undo = false) {
    if (!before.nodes.some(n => n.metadata?.productionLock === session.projectId)) return;
    const ids = lockedIds({ ...before, projectId: session.projectId });
    const current = new Map(after.nodes.map(n => [n.id, n]));
    const edges = (doc: Document) => JSON.stringify(doc.connections.filter(c => ids.has(c.toNodeId)));
    const fail = () => { throw new PluginError("CANVAS_SHOT_LOCKED"); };
    if (edges(before) !== edges(after)) fail();
    for (const previous of before.nodes) {
        if (!ids.has(previous.id)) continue;
        const next = current.get(previous.id);
        if (!next || previous.type !== next.type || previous.title !== next.title) throw new PluginError("CANVAS_SHOT_LOCKED");
        const old = previous.metadata ?? {}, now = next.metadata ?? {};
        const unlock = old.productionLock === session.projectId && !now.productionLock && (undo || unlocking.get(session) === previous.id);
        if (!unlock && (old.productionLock !== now.productionLock || JSON.stringify(old.productionLockMembers) !== JSON.stringify(now.productionLockMembers))) fail();
        const task = old.webVideoTask || old.webVideoSubmissionId || old.tasks?.length || old.cgerRecoveryId || old.status === "loading";
        const recovery = system === "local-original" && !old.storageKey && !!now.storageKey ||
            !!task && ["generation", "model-task", "web-video-task"].includes(system ?? "");
        if (recovery) continue;
        if (previous.width !== next.width || previous.height !== next.height) fail();
        if (old === now) continue;
        const safe = (m: typeof old) => {
            const copy = { ...m };
            delete copy.productionEpisode;
            delete copy.productionAdopted;
            if (unlock) {
                delete copy.productionLock;
                delete copy.productionLockMembers;
            }
            return JSON.stringify(copy);
        };
        if (safe(old) !== safe(now)) fail();
    }
}
