import { lockedIds } from "@workbench/components/canvas/shots/production-lock";
import { validExtendedDuration } from "@infinite-canvas/shared/cger-duration";
import { findGroupModel, modelOptionName, useConfigStore } from "@workbench/stores/use-config-store";
import { nanoid } from "nanoid";
import { createGraphDraft, type CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { getNodeDefinition } from "./node-registry";
import { getNodeSpec } from "@workbench/constant/canvas";
import type { ViewportTransform } from "@workbench/types/canvas";
import { canvasApply, nodeGenerate } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { workspaceBinding } from "@workbench/lib/plugins/registry";
import type { CanvasSession } from "./canvas-session";

export type CanvasAgentSnapshot = {
    projectId: string;
    title: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    selectedNodeIds: string[];
    viewport: ViewportTransform;
};

const NODE_GAP = 40;

/** 只保留与当前行相交的实体，分组框允许覆盖成员。 */
function placementRow(node: CanvasNodeData, nodes: readonly CanvasNodeData[]) {
    const { y } = node.position;
    const candidates: CanvasNodeData[] = [];
    let ordered = true;
    for (const item of nodes) {
        if (item.type === CanvasNodeType.Group || item.position.y >= y + node.height || item.position.y + item.height <= y) continue;
        if (item.position.x < (candidates.at(-1)?.position.x ?? -Infinity)) ordered = false;
        candidates.push(item);
    }
    return { y, height: node.height, candidates, ordered };
}

function avoidOverlap(node: CanvasNodeData, row: ReturnType<typeof placementRow>) {
    // 横坐标有序时，撞到一个节点后，之前跳过的节点都已在左侧。
    // 乱序布局仍按原文档顺序寻找第一个碰撞，保留重叠节点的避让结果。
    const { x, y } = node.position;
    let nextX = x;
    for (let index = 0; index < row.candidates.length; index++) {
        const item = row.candidates[index];
        if (nextX < item.position.x + item.width && item.position.x < nextX + node.width) {
            nextX = item.position.x + item.width + NODE_GAP;
            if (!row.ordered) index = -1;
        }
    }
    if (nextX !== x) node.position = { x: nextX, y };
    if (nextX < (row.candidates.at(-1)?.position.x ?? -Infinity)) row.ordered = false;
    row.candidates.push(node);
}

function isSimpleUpdate(op: CanvasAgentOp) {
    return op.type === "update_node" && op.patch?.type === undefined && !op.patch?.position &&
        op.patch?.metadata?.groupId === undefined && op.metadata?.groupId === undefined;
}

/**
 * 网页负责补齐操作数据和应用交互状态，文档变更统一交给 shared 的画布模块。
 */
export function prepareCanvasAgentOps(snapshot: CanvasAgentSnapshot, ops: CanvasAgentOp[]) {
    const draft = createGraphDraft({ nodes: snapshot.nodes, connections: snapshot.connections });
    let selectedNodeIds = snapshot.selectedNodeIds;
    let viewport = snapshot.viewport;
    const documentOps: CanvasDocumentOp[] = [];
    let row: ReturnType<typeof placementRow> | undefined;
    let lastPlacement: { x: number; y: number; width: number; height: number; nextX: number } | undefined;
    for (let index = 0; index < ops.length; index++) {
        const op = ops[index];
        if (op.type === "run_generation") continue;
        if (op.type === "set_viewport") { viewport = op.viewport; continue; }
        if (op.type === "select_nodes") { selectedNodeIds = op.ids.filter((id) => draft.node(id)); continue; }
        let documentOp: CanvasDocumentOp;
        if (op.type !== "add_node" && op.type !== "connect_nodes") {
            row = undefined;
            lastPlacement = undefined;
        }
        if (op.type === "add_node") {
            const type = op.nodeType ?? CanvasNodeType.Text;
            const spec = getNodeSpec(type);
            const node: CanvasNodeData = { id: op.id ?? nanoid(), type, title: op.title ?? spec.title, position: op.position ?? { x: op.x ?? index * 36, y: op.y ?? index * 36 }, width: op.width ?? spec.width, height: op.height ?? spec.height, metadata: { ...spec.metadata, ...op.metadata } };
            if (node.type !== CanvasNodeType.Group) {
                const { x, y } = node.position;
                const { width, height } = node;
                // 同尺寸节点从同一位置连续新增时，旧碰撞仍优先于新追加的节点。
                if (lastPlacement && lastPlacement.x === x && lastPlacement.y === y && lastPlacement.width === width && lastPlacement.height === height) {
                    node.position = { x: lastPlacement.nextX, y };
                }
                if (!row || row.y !== y || row.height !== height) row = placementRow(node, draft.nodes);
                avoidOverlap(node, row);
                lastPlacement = { x, y, width, height, nextX: node.position.x };
            }
            const added = { type: "add_node", node } as const;
            draft.apply(added);
            const parsed = draft.node(node.id)!;
            const group = parsed.metadata?.groupId;
            if (group !== undefined && (parsed.type === CanvasNodeType.Group || draft.node(group)?.type !== CanvasNodeType.Group))
                throw new Error("GROUP_MEMBER_INVALID");
            documentOps.push(added);
            selectedNodeIds = [parsed.id];
            continue;
        } else if (op.type === "group_nodes") {
            documentOp = { ...op, id: op.id ?? nanoid(), title: op.title ?? "组" };
            selectedNodeIds = [documentOp.id];
        } else if (index + 1 < ops.length && isSimpleUpdate(op) && isSimpleUpdate(ops[index + 1])) {
            // 仅合并不改变节点身份、位置与组关系的更新，保留结构操作逐条校验。
            const start = index;
            index++;
            while (index + 1 < ops.length && isSimpleUpdate(ops[index + 1])) index++;
            const updates = ops.slice(start, index + 1) as CanvasDocumentOp[];
            for (const update of updates) draft.apply(update);
            draft.validate();
            documentOps.push(...updates);
            selectedNodeIds = selectedNodeIds.filter(id => draft.node(id));
            continue;
        } else if (op.type === "connect_nodes") {
            // Linking does not move nodes. Validate each contiguous group of links
            // against the same node index and preserve the original order of edges.
            const links: CanvasDocumentOp[] = [];
            for (; index < ops.length; index++) {
                const link = ops[index];
                if (link.type !== "connect_nodes") break;
                links.push({ type: "connect_nodes", connection: { id: link.id ?? nanoid(), fromNodeId: link.fromNodeId, toNodeId: link.toNodeId } });
            }
            index--;
            for (const link of links) draft.apply(link);
            draft.validate();
            documentOps.push(...links);
            selectedNodeIds = selectedNodeIds.filter(id => draft.node(id));
            continue;
        } else if (op.type === "delete_node") {
            documentOp = { type: "delete_node", ids: op.ids ?? (op.id ? [op.id] : draft.nodes.filter((node) => node.type === op.nodeType).map((node) => node.id)) };
        } else if (op.type === "delete_connections") {
            documentOp = { type: "delete_connections", ids: op.ids ?? (op.id ? [op.id] : []), all: op.all };
        } else {
            documentOp = op;
            if (op.type === "set_group_members") selectedNodeIds = [op.groupId];
            if (op.type === "ungroup_nodes") selectedNodeIds = draft.nodes.filter((node) => op.ids.includes(node.id) || (node.metadata?.groupId && op.ids.includes(node.metadata.groupId))).map((node) => node.id);
        }
        draft.apply(documentOp);
        draft.validate();
        documentOps.push(documentOp);
        selectedNodeIds = selectedNodeIds.filter((id) => draft.node(id));
    }
    const graph = draft.finish();
    if (snapshot.nodes.some(n => n.metadata?.productionLock === snapshot.projectId)) {
        const locked = lockedIds(snapshot);
        for (const node of snapshot.nodes) {
            if (locked.has(node.id) && draft.node(node.id) !== node) throw Error("SHOT_LOCKED");
        }
        if (graph.connections !== snapshot.connections) {
            const old = snapshot.connections.filter(edge => locked.has(edge.toNodeId));
            const now = graph.connections.filter(edge => locked.has(edge.toNodeId));
            if (old.length !== now.length || old.some((edge,i)=>now[i]!==edge)) throw Error("SHOT_LOCKED");
        }
        if (ops.some(op=>op.type==="run_generation" && locked.has(op.nodeId))) throw Error("SHOT_LOCKED");
    }
    // Resolve the final node, including inherited seconds after a model change.
    for (const op of documentOps) {
        if (op.type !== "add_node" && op.type !== "update_node") continue;
        const meta = op.type === "add_node" ? op.node.metadata : op.patch?.metadata;
        if (meta?.seconds === undefined && meta?.model === undefined) continue;
        const id = op.type === "add_node" ? op.node.id : op.id;
        const node = draft.node(id);
        const seconds = Number(node?.metadata?.seconds);
        const selected = node?.metadata?.model || "";
        const catalog = findGroupModel(useConfigStore.getState().config, selected)?.model?.catalog;
        const valid = catalog?.line ? catalog.seconds?.includes(seconds) : validExtendedDuration(modelOptionName(selected), seconds);
        if (seconds > 30 && (node?.type !== "video" || !valid))
            throw Error("VIDEO_DURATION_OUT_OF_RANGE");
    }
    const generations = ops.flatMap((op) => {
        if (op.type !== "run_generation") return [];
        const node = draft.node(op.nodeId);
        if (!node) throw new Error("NODE_NOT_FOUND");
        const mode = node.type === "text" || node.type === "image" || node.type === "audio" || node.type === "video" ? node.type : getNodeDefinition(node.type)?.useBuiltinPanel?.mode;
        if (!mode || op.mode && op.mode !== mode) throw new Error("INVALID_ARGUMENTS");
        return [{ nodeId: node.id, mode, prompt: op.prompt ?? node.metadata?.composerContent ?? node.metadata?.prompt ?? "" }];
    });
    return { snapshot: { ...snapshot, ...graph, selectedNodeIds, viewport }, documentOps, generations };
}

export async function executeCanvasAgentOps(session: CanvasSession, title: string, ops: CanvasAgentOp[]) {
    session.signal.throwIfAborted();
    if (session.hasActivePreview()) throw new Error("CANVAS_BUSY");
    const before = session.getSnapshot();
    const prepared = prepareCanvasAgentOps({ projectId: session.projectId, title, nodes: before.nodes, connections: before.connections, selectedNodeIds: before.selection.nodeIds, viewport: before.viewport }, ops);
    const scope = Object.freeze({ ...workspaceBinding, kind: "project" as const, projectId: session.projectId, signal: session.signal });
    const controller = new AbortController();
    const signal = AbortSignal.any([session.signal, controller.signal]);
    const unsubscribe = session.on("document.committed", (event) => { if (event.operation !== "transact") controller.abort(new PluginError("PLUGIN_INACTIVE")); });
    try {
        await executeCommand(canvasApply, { ops: prepared.documentOps, selection: { nodeIds: prepared.snapshot.selectedNodeIds, connectionId: null }, viewport: prepared.snapshot.viewport }, { scope, session, signal, source: { kind: "agent" } });
        await session.flush();
        signal.throwIfAborted();
        // 已落盘的异步生成生命周期只归属项目会话（session.signal），绝不绑定单次工具事务短命 controller.signal
        for (const operation of prepared.generations) void executeCommand(nodeGenerate, operation, { scope, session, source: { kind: "agent" } }).catch((error) => console.error("[canvas] generation command", error));
        const current = session.getSnapshot();
        return { projectId: session.projectId, title, nodes: current.nodes, connections: current.connections, selectedNodeIds: current.selection.nodeIds, viewport: current.viewport };
    } finally { unsubscribe(); }
}
