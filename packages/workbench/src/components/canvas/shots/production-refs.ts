import type { CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { sha256Hex } from "@infinite-canvas/shared/utils/crypto-hash";
import { blobSha256 } from "@infinite-canvas/shared/utils/sha256";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { storage } from "@workbench/services/storage/runtime";
import { buildNodeGenerationInputs, videoContext } from "../canvas-node-generation";
import { branch, numberOf } from "./graph";
import { lockedIds } from "./production-lock";
export { isLocked, setLocked, assertUnlocked } from "./production-lock";

type Graph = Pick<CanvasSessionSnapshot, "projectId" | "nodes" | "connections">;
type Source = { id: string; kind: string; title: string; digest?: string };
type Baseline = NonNullable<CanvasNodeMetadata["productionRefs"]>;
export type Impact = {
    id: string;
    title: string;
    locked: boolean;
    changes: { old: string; current: string; order: number; sourceId: string }[];
    state: "changed" | "unknown" | "same" | "new";
    version?: string;
    sourceId?: string;
    sources: Source[];
    revision: number;
    projectId: string;
    upstream?: string[];
};
export const hash = (data: unknown) => sha256Hex(new TextEncoder().encode(JSON.stringify(data)));


type Media = { storageKey?: string; url?: string; dataUrl?: string; content?: string };
export async function fileDigest(kind: string, source: Media, cache = new Map<string, Promise<string | undefined>>()) {
    const key = source.storageKey;
    const url = source.url || source.dataUrl || source.content;
    const store = kind === "image" ? storage.images : storage.media;
    if (!key && !url?.startsWith("data:")) return undefined;
    const token = key ? kind + ":" + key : url!;
    const pending = cache.get(token);
    if (pending) return pending;
    const read = async () => {
        const blob = key ? await store.getItem<Blob>(key) : await fetch(url!).then(r => r.blob());
        if (!blob?.size) return undefined;
        return hash([blob.type, await blobSha256(blob)]);
    };
    const digest = read().catch(() => undefined);
    cache.set(token, digest);
    return digest;
}

function describes(node: CanvasNodeData) {
    return node.type === "video" || (node.type === "image" && (numberOf(node.title) || node.metadata?.productionRefs));
}

function baseline(graph: Graph, node: CanvasNodeData) {
    const saved = node.metadata?.productionRefs;
    return saved?.projectId === graph.projectId && saved.nodeId === node.id && Array.isArray(saved.sources) ? saved.sources : undefined;
}

function label(source?: Source) {
    if (!source) return "无";
    return source.title + (source.digest ? " · " + source.digest.slice(0, 10) : " · 待核原件");
}

export async function sourcesOf(graph: Graph, node: CanvasNodeData, cache: Map<string, Promise<string | undefined>>, prompt = node.metadata?.composerContent ?? node.metadata?.prompt ?? "") {
    const inputs = buildNodeGenerationInputs(node.id, graph.nodes, graph.connections);
    const video = node.type === "video" ? videoContext(node, graph.nodes, graph.connections, prompt, "render") : undefined;
    const list = inputs.flatMap(item => item.type === "group" ? item.children : [item]);
    const ids = new Set(list.map(item => item.nodeId));
    const selection = new Set(parseComposerTokens(prompt).flatMap(t => t.type === "reference" ? [t.nodeId] : []));
    const selective = inputs.some(item => ["text", "group"].includes(item.type) && selection.has(item.nodeId));
    const chosen = new Set(inputs.flatMap(item => selective && !selection.has(item.nodeId) ? [] :
        item.type === "group" ? item.children.map(c => c.nodeId) : [item.nodeId]));
    const included = video ? new Set(video.rows.filter(r => r.included).map(r => r.nodeId)) : chosen;
    const sources: Source[] = [];
    if (video?.policy === "saved") {
        for (const [i, ref] of (node.metadata?.references ?? []).entries()) {
            sources.push({ id: "saved-" + i, kind: ref.kind, title: "上次素材 " + (i + 1), digest: await fileDigest(ref.kind, ref, cache) });
        }
    } else {
        for (const item of list) {
            if (!included.has(item.nodeId)) continue;
            const media = item.image || item.video || item.audio;
            sources.push({ id: item.nodeId, kind: item.type, title: item.title,
                digest: media ? await fileDigest(item.type, media, cache) : item.text ? hash(item.text) : undefined });
        }
        const links = new Set(graph.connections.filter(c => c.toNodeId === node.id).map(c => c.fromNodeId));
        for (const src of graph.nodes) {
            if (!links.has(src.id) && !links.has(src.metadata?.groupId ?? "")) continue;
            if (!ids.has(src.id) && src.type !== "group" && (!selective || selection.has(src.id) || selection.has(src.metadata?.groupId ?? ""))) {
                sources.push({ id: src.id, kind: src.type, title: src.title });
            }
        }
    }
    const unknown = sources.some(s => !s.digest) || !!video?.errors.length || [...selection].some(id => !inputs.some(i => i.nodeId === id));
    return { sources, unknown };
}

function key(s?: Source) {
    return s && [s.id, s.kind, s.digest];
}

export async function inspectReferences(session: CanvasSession): Promise<Impact[]> {
    const graph = session.getSnapshot();
    const cache = new Map<string, Promise<string | undefined>>();
    const rows: Impact[] = [];
    const locked = lockedIds(graph);
    for (const node of graph.nodes.filter(describes)) {
        session.signal.throwIfAborted();
        const old = baseline(graph, node);
        const { sources, unknown } = await sourcesOf(graph, node, cache);
        const changes: Impact["changes"] = [];
        for (let i = 0; i < Math.max(old?.length || 0, sources.length); i++) {
            const before = old?.[i], current = sources[i];
            if (!current?.digest || JSON.stringify(key(before)) !== JSON.stringify(key(current))) {
                changes.push({ old: label(before), current: label(current), order: i + 1, sourceId: current?.id || before?.id || "" });
            }
        }
        rows.push({ id: node.id, title: node.title, locked: locked.has(node.id), changes, sources,
            projectId: graph.projectId, revision: graph.revision, sourceId: node.metadata?.versionOf,
            version: unknown ? undefined : hash(sources.map(key)),
            state: unknown ? "unknown" : !old ? "new" : changes.length ? "changed" : "same" });
    }
    // An upstream change can affect a shot even while its current rendered image is untouched.
    const downstream = new Map<string, Impact[]>();
    for (const row of rows) for (const source of row.sources) {
        const targets = downstream.get(source.id) ?? [];
        targets.push(row);
        downstream.set(source.id, targets);
    }
    for (const origin of rows.filter(r => r.state === "changed" || r.state === "unknown")) {
        const visited = new Set([origin.id]);
        const queue = [origin.id];
        for (let i = 0; i < queue.length; i++) {
            for (const target of downstream.get(queue[i]) ?? []) {
                if (visited.has(target.id)) continue;
                visited.add(target.id);
                queue.push(target.id);
                (target.upstream ??= []).push(origin.title);
            }
        }
    }
    if (session.getSnapshot().revision !== graph.revision) throw Error("画布已变化，请重新核对。");
    return rows;
}

async function checked(session: CanvasSession, impact: Impact) {
    const fresh = (await inspectReferences(session)).find(r => r.id === impact.id);
    if (!fresh || fresh.projectId !== impact.projectId || fresh.revision !== impact.revision || fresh.version !== impact.version)
        throw Error("画布或素材已变化，请重新核对。");
    if (fresh.locked) throw Error("镜头已锁定。");
    if (!fresh.version) throw Error("请先补齐原件。");
    return fresh;
}

export function referenceRecord(graph: Graph, nodeId: string, sources: Source[]): Baseline {
    return { projectId: graph.projectId, nodeId, sources: sources.map(source => {
        if (!source.digest) throw Error("参考原件待核。");
        return { ...source, digest: source.digest };
    }) };
}

export async function acknowledgeReferences(session: CanvasSession, impact: Impact) {
    const fresh = await checked(session, impact);
    const graph = session.getSnapshot();
    if (graph.revision !== fresh.revision) throw Error("画布已变化，请重新核对。");
    const metadata: CanvasNodeMetadata = { productionRefs: referenceRecord(graph, fresh.id, fresh.sources) };
    session.transact([{ type: "update_node", id: fresh.id, metadata }], { source: { kind: "ui" } });
}

export async function establishBaselines(session: CanvasSession, impacts: Impact[]) {
    const graph = session.getSnapshot();
    const fresh = new Map((await inspectReferences(session)).map(r => [r.id, r]));
    const ops = impacts.map(row => {
        const current = fresh.get(row.id);
        if (!current || current.locked || current.state !== "new" || row.state !== "new" ||
            row.projectId !== graph.projectId || row.revision !== graph.revision || current.version !== row.version)
            throw Error("画布或素材已变化，请重新核对。");
        return { type: "update_node" as const, id: row.id, metadata: { productionRefs: referenceRecord(graph, row.id, current.sources) } };
    });
    if (session.getSnapshot().revision !== graph.revision || !ops.length) throw Error("画布已变化，请重新核对。");
    session.transact(ops, { source: { kind: "ui" } });
}

export async function branchReferenceVersion(session: CanvasSession, impact: Impact, replace?: { from: string; to: string }) {
    const fresh = await checked(session, impact);
    const graph = session.getSnapshot();
    if (graph.revision !== fresh.revision) throw Error("画布已变化，请重新核对。");
    if (replace) {
        const source = fresh.sources.find(s => s.id === replace.from);
        const dest = graph.nodes.find(n => n.id === replace.to);
        if (!source || !dest || dest.type !== source.kind || !await fileDigest(dest.type, dest.metadata ?? {}))
            throw Error("请选同类且原件可核的素材。");
        if (session.getSnapshot().revision !== graph.revision) throw Error("画布已变化，请重新核对。");
    }
    return branch(session, impact.id, { replace });
}
