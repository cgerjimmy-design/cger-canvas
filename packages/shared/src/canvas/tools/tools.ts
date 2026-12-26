import { toolInputSchemas, toolNames, type ToolName } from "./schemas.js";
import type { CanvasNode, CanvasSnapshot } from "./types.js";

export function isToolName(name: unknown): name is ToolName {
    return typeof name === "string" && toolNames.includes(name as ToolName);
}

export function parseToolInput(name: ToolName, input: unknown) {
    return toolInputSchemas[name].parse(input ?? {});
}

type StateFilter = { ids?: string[]; types?: string[]; selectedOnly?: boolean; groupId?: string; keyword?: string; includeConnections?: boolean; offset?: number };
const STATE_NODE_LIMIT = 200;

type Edges = CanvasSnapshot["connections"];

/** Only reuse this lookup with the same immutable graph. Returned lists follow
 * document order even when callers request duplicates or reverse the IDs. */
export function createCanvasReadIndex({ nodes, connections }: CanvasSnapshot) {
    const order = new Map<string, number>();
    const groups = new Map<string, CanvasNode[]>();
    const incident = new Map<string, number[]>();
    let indexed = false, linked = false;
    function prepare() {
        if (indexed) return;
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            order.set(node.id, i);
            const id = node.metadata?.groupId;
            if (typeof id === "string" && id) {
                const members = groups.get(id);
                if (members) members.push(node);
                else groups.set(id, [node]);
            }
        }
        indexed = true;
    }
    function connect(id: string, i: number) {
        const list = incident.get(id);
        if (list) list.push(i);
        else incident.set(id, [i]);
    }
    return {
        nodes, connections,
        group(id: string) {
            prepare();
            return groups.get(id) ?? [];
        },
        pick(ids: Set<string>) {
            prepare();
            const found: number[] = [];
            for (const id of ids) {
                const i = order.get(id);
                if (i !== undefined) found.push(i);
            }
            return found.sort((a, b) => a - b).map(i => nodes[i]);
        },
        edges(ids: Set<string>): Edges {
            if (!ids.size || !connections.length) return [];
            if (!linked) {
                for (let i = 0; i < connections.length; i++) {
                    const { fromNodeId, toNodeId } = connections[i];
                    connect(fromNodeId, i);
                    if (toNodeId !== fromNodeId) connect(toNodeId, i);
                }
                linked = true;
            }
            if (ids.size === 1) return (incident.get(ids.values().next().value!) ?? []).map(i => connections[i]);
            const items = new Set<number>();
            for (const id of ids) for (const i of incident.get(id) ?? []) items.add(i);
            if (items.size > connections.length / 3) return connections.filter((_, i) => items.has(i));
            return [...items].sort((a, b) => a - b).map(i => connections[i]);
        },
    };
}
type ReadIndex = ReturnType<typeof createCanvasReadIndex>;

/** 概览只提供定位与判断需要的字段，详情按节点读取。 */
export function compactCanvasState(state: CanvasSnapshot, input: StateFilter = {}, index?: ReadIndex) {
    if (index && (index.nodes !== state.nodes || index.connections !== state.connections)) index = undefined;
    const selected = input.selectedOnly ? new Set(state.selectedNodeIds) : undefined;
    const requested = input.ids && new Set(input.ids);
    const keyword = input.keyword?.toLowerCase();
    const candidates = !index ? state.nodes : requested ? index.pick(requested)
        : input.groupId ? index.group(input.groupId) : selected && selected.size < state.nodes.length / 3 ? index.pick(selected) : state.nodes;
    const matched = candidates.filter((node) => (!requested || requested.has(node.id))
        && (!input.types || input.types.includes(node.type))
        && (!selected || selected.has(node.id))
        && (input.groupId === undefined || node.metadata?.groupId === input.groupId)
        && (!keyword || [node.title, node.type === "text" ? node.metadata?.content : undefined].some((value) => typeof value === "string" && value.toLowerCase().includes(keyword))));
    const nodes = matched.slice(input.offset ?? 0, (input.offset ?? 0) + STATE_NODE_LIMIT);
    const ids = new Set(nodes.map((node) => node.id));
    return {
        projectId: state.projectId, title: state.title, nodeCount: state.nodes.length, matchedCount: matched.length, ...(matched.length > (input.offset ?? 0) + nodes.length ? { truncated: true, nextOffset: (input.offset ?? 0) + nodes.length } : {}),
        selectedNodeIds: state.selectedNodeIds, viewport: state.viewport,
        nodes: compactNodes(nodes, state.nodes, false, index),
        ...(input.includeConnections === false ? {} : { connections: index ? index.edges(ids) : state.connections.filter((edge) => ids.has(edge.fromNodeId) || ids.has(edge.toNodeId)) }),
    };
}

export function readCanvasNodes(state: CanvasSnapshot, ids: string[], index?: ReadIndex) {
    if (index && index.nodes !== state.nodes) index = undefined;
    const requested = new Set(ids);
    const nodes = index ? index.pick(requested) : state.nodes.filter((node) => requested.has(node.id));
    const found = new Set(nodes.map((node) => node.id));
    return { projectId: state.projectId, nodes: compactNodes(nodes, state.nodes, true, index), missingIds: ids.filter((id) => !found.has(id)) };
}

/** 白名单输出，不序列化图片编码、临时链接、脚本或原始错误。 */
function compactNodes(nodes: CanvasNode[], allNodes: CanvasNode[], detail = false, index?: ReadIndex) {
    const members = new Map<string, string[]>();
    if (!index && nodes.some(node => node.type === "group")) for (const node of allNodes) {
        const groupId = node.metadata?.groupId as string | undefined;
        if (groupId && node.type !== "group") {
            const group = members.get(groupId);
            if (group) group.push(node.id);
            else members.set(groupId, [node.id]);
        }
    }
    return nodes.map((node) => {
        const data = node.metadata ?? {};
        const content = node.type === "text" ? data.content as string | undefined : undefined;
        const truncated = !detail && content !== undefined && content.length > 240;
        const keys = detail
            ? ["status", "groupId", "generationType", "model", "reasoningEffort", "size", "quality", "background", "count", "textCount", "seconds", "vquality", "generateAudio", "watermark", "videoMode", "videoPromptPolicy", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions", "naturalWidth", "naturalHeight", "durationMs", "mimeType", "storageKey", "primaryImageId", "primaryTextId", "freeResize", "fontSize"]
            : ["status", "groupId"];
        return {
            id: node.id, type: node.type, title: node.title, position: node.position, width: node.width, height: node.height,
            metadata: {
                ...Object.fromEntries(keys.filter((key) => data[key] !== undefined).map((key) => [key, data[key]])),
                ...(content === undefined ? {} : { content: truncated ? `${content.slice(0, 120)}...` : content, ...(truncated ? { contentTruncated: true } : {}) }),
                ...(detail && (data.composerContent !== undefined || data.prompt !== undefined) ? { prompt: data.composerContent ?? data.prompt } : {}),
                ...(detail && Array.isArray(data.images) ? { images: data.images.map((item) => ({ id: item.id, status: item.status, storageKey: item.storageKey, naturalWidth: item.naturalWidth, naturalHeight: item.naturalHeight })) } : {}),
                ...(detail && Array.isArray(data.texts) ? { texts: data.texts.map((item) => ({ id: item.id, status: item.status, content: item.content })) } : {}),
            },
            ...(node.type === "group" ? { memberIds: index ? index.group(node.id).filter(n => n.type !== "group").map(n => n.id) : members.get(node.id) ?? [] } : {}),
        };
    });
}

/** 写操作只回传变化；未变化的画布不再反复进入模型上下文。 */
export function summarizeCanvasChanges(before: CanvasSnapshot, after: CanvasSnapshot, ops: Array<{ type: string; nodeId?: string }>) {
    const changedGroups = new Set<unknown>();
    const deletedNodeIds: string[] = [];
    let changed: CanvasNode[] = [];
    let createdNodeIds: string[] = [];
    // 改稿、平移保留节点顺序。按位置比较引用，避免构造全画布的两份索引。
    if (before.nodes.length === after.nodes.length && before.nodes.every((node, i) => node.id === after.nodes[i].id)) {
        for (let i = 0; i < after.nodes.length; i++) {
            const node = after.nodes[i];
            const previous = before.nodes[i];
            if (node === previous) continue;
            changed.push(node);
            if (previous.metadata?.groupId !== undefined) changedGroups.add(previous.metadata.groupId);
            if (node.metadata?.groupId !== undefined) changedGroups.add(node.metadata.groupId);
        }
        if (changedGroups.size) {
            changed = after.nodes.filter((node, i) => node !== before.nodes[i] || changedGroups.has(node.id));
        }
    } else {
        const oldNodes = new Map(before.nodes.map(node => [node.id, node]));
        const nextIds = new Set(after.nodes.map(node => node.id));
        for (const node of after.nodes) {
            if (oldNodes.get(node.id) !== node) {
                changedGroups.add(oldNodes.get(node.id)?.metadata?.groupId);
                changedGroups.add(node.metadata?.groupId);
            }
        }
        for (const node of before.nodes) {
            if (!nextIds.has(node.id)) {
                deletedNodeIds.push(node.id);
                changedGroups.add(node.metadata?.groupId);
            }
        }
        changed = after.nodes.filter(node => oldNodes.get(node.id) !== node || changedGroups.has(node.id));
        createdNodeIds = changed.filter(node => !oldNodes.has(node.id)).map(node => node.id);
    }
    let addedConnections: Edges = [];
    let deletedConnectionIds: string[] = [];
    if (before.connections !== after.connections) {
        const oldEdges = new Set(before.connections.map(edge => edge.id));
        const nextEdges = new Set(after.connections.map(edge => edge.id));
        addedConnections = after.connections.filter(edge => !oldEdges.has(edge.id));
        deletedConnectionIds = before.connections.filter(edge => !nextEdges.has(edge.id)).map(edge => edge.id);
    }
    const submittedNodeIds = ops.filter((op) => op.type === "run_generation").map((op) => op.nodeId);
    return {
        projectId: after.projectId,
        ...(createdNodeIds.length ? { createdNodeIds } : {}),
        ...(changed.length ? { nodes: compactNodes(changed, after.nodes) } : {}),
        ...(deletedNodeIds.length ? { deletedNodeIds } : {}),
        ...(addedConnections.length ? { addedConnections } : {}),
        ...(deletedConnectionIds.length ? { deletedConnectionIds } : {}),
        ...(before.selectedNodeIds.length !== after.selectedNodeIds.length || before.selectedNodeIds.some((id, index) => id !== after.selectedNodeIds[index]) ? { selectedNodeIds: after.selectedNodeIds } : {}),
        ...(before.viewport !== after.viewport ? { viewport: after.viewport } : {}),
        ...(submittedNodeIds.length ? { submittedNodeIds } : {}),
    };
}

export function nextCanvasX(state: CanvasSnapshot | null) {
    const nodes = state?.nodes ?? [];
    return nodes.length ? Math.max(...nodes.map((node) => node.position.x + node.width)) + 80 : 0;
}
