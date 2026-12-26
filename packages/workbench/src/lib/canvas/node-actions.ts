import { commitHostTransaction } from "@workbench/lib/canvas/host-transaction";
import type { CanvasSnapshot, CommandContext, PluginCommand } from "@infinite-canvas/plugin-sdk";
import { canvasDeleteNodes, canvasGroupNodes, canvasUngroupNodes, commands, nodeDuplicate, nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { canGroupSelectedNodes } from "@infinite-canvas/shared/canvas/ops/groups";
import { canvasNodeMedia } from "@infinite-canvas/shared/canvas/ops/archive-resources";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { nanoid } from "nanoid";
import { canExecuteCommand, executeCommand } from "@workbench/lib/plugins/commands";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import type { CanvasSession } from "./canvas-session";
import { cloneNodeForCopy } from "./node-copy";

export function registerCanvasNodeActions(session: CanvasSession, onGroupedSelection: (nodeIds: readonly string[]) => void) {
    const getTargets = (nodeIds: string[], context: CommandContext) => {
        context.signal.throwIfAborted();
        if (session.signal.aborted || context.canvas?.projectId !== session.projectId) throw new PluginError("PLUGIN_PROJECT_CHANGED");
        const { nodes } = context.canvas.getSnapshot();
        const selected = new Set(nodeIds);
        const existing = new Set(nodes.map((node) => node.id));
        if (!selected.size || nodeIds.some((id) => !existing.has(id))) throw new PluginError("PLUGIN_NOT_FOUND");
        return { nodes, selected };
    };
    const contributions: PluginCommand<{ nodeIds: string[] }, CanvasSnapshot>[] = [
        {
            command: canvasDeleteNodes,
            title: "删除节点",
            enabled: ({ nodeIds }, context) => Boolean(getTargets(nodeIds, context)),
            run: async ({ nodeIds }, context) => {
                getTargets(nodeIds, context);
                return context.canvas!.transact([{ type: "delete_node", ids: nodeIds }], { selection: { nodeIds: [], connectionId: null } });
            },
        },
        {
            command: canvasUngroupNodes,
            title: "解散分组",
            enabled: ({ nodeIds }, context) => {
                const { nodes, selected } = getTargets(nodeIds, context);
                return nodes.some((node) => selected.has(node.id) && (node.type === CanvasNodeType.Group || Boolean(node.metadata?.groupId)));
            },
            run: async ({ nodeIds }, context) => {
                const { nodes, selected } = getTargets(nodeIds, context);
                const members = nodes.filter((node) => node.type !== CanvasNodeType.Group && (selected.has(node.id) || node.metadata?.groupId && selected.has(node.metadata.groupId))).map((node) => node.id);
                const result = await context.canvas!.transact([{ type: "ungroup_nodes", ids: nodeIds }], { selection: { nodeIds: members, connectionId: null } });
                context.signal.throwIfAborted();
                if (session.signal.aborted) throw new PluginError("PLUGIN_PROJECT_CHANGED");
                onGroupedSelection(members);
                return result;
            },
        },
        {
            command: canvasGroupNodes,
            title: "打组",
            enabled: ({ nodeIds }, context) => canGroupSelectedNodes(getTargets(nodeIds, context).selected, session.getSnapshot().nodes),
            run: async ({ nodeIds }, context) => {
                getTargets(nodeIds, context);
                const id = nanoid();
                const result = await context.canvas!.transact([{ type: "group_nodes", ids: nodeIds, id, title: "组" }], { selection: { nodeIds: [id], connectionId: null } });
                context.signal.throwIfAborted();
                if (session.signal.aborted) throw new PluginError("PLUGIN_PROJECT_CHANGED");
                onGroupedSelection([id]);
                return result;
            },
        },
    ];
    const duplicate: PluginCommand<{ nodeId: string }, CanvasSnapshot> = {
        command: nodeDuplicate,
        title: "复制节点",
        enabled: ({ nodeId }, context) => Boolean(getTargets([nodeId], context)),
        run: async ({ nodeId }, context) => {
            const { nodes } = getTargets([nodeId], context);
            const source = nodes.find((node) => node.id === nodeId)!;
            const sourceList = source.type === CanvasNodeType.Group
                ? [source, ...nodes.filter((item) => item.metadata?.groupId === nodeId)]
                : [source];
            let step = 1;
            while (
                step < 24 &&
                nodes.some((existing) => Math.abs(existing.position.x - (source.position.x + 36 * step)) < 12 && Math.abs(existing.position.y - (source.position.y + 36 * step)) < 12)
            ) {
                step += 1;
            }
            const offset = 36 * step;
            const idMap = new Map(sourceList.map((item) => [item.id, nanoid()]));
            const id = idMap.get(nodeId)!;
            const clonedNodes = sourceList.map((item) => {
                const cloned = cloneNodeForCopy(item);
                let metadata = cloned.metadata;
                if (metadata?.groupId && idMap.has(metadata.groupId)) {
                    metadata = { ...metadata, groupId: idMap.get(metadata.groupId) };
                }
                if (metadata && ["text", "image", "video", "audio"].includes(cloned.type)) {
                    for (const field of ["composerContent", "prompt"] as const) {
                        const value: string | undefined = metadata[field];
                        if (value === undefined) continue;
                        const content = parseComposerTokens(value)
                            .map((token) => {
                                const mapped = token.type === "reference" ? idMap.get(token.nodeId) : undefined;
                                return mapped === undefined ? token.value : formatConfigReference(mapped);
                            })
                            .join("");
                        if (content !== value) metadata = { ...metadata, [field]: content };
                    }
                }
                return {
                    ...cloned,
                    id: idMap.get(item.id)!,
                    title: item.id === nodeId ? (item.title.endsWith(" Copy") ? item.title : `${item.title} Copy`) : item.title,
                    position: { x: item.position.x + offset, y: item.position.y + offset },
                    metadata,
                };
            });
            const commit = () => {
                const canvas = context.canvas!;
                const sourceIds = new Set(sourceList.map((item) => item.id));
                const connections = canvas
                    .getConnections()
                    .filter((edge) => sourceIds.has(edge.toNodeId))
                    .map((edge) => ({
                        ...edge,
                        id: nanoid(),
                        fromNodeId: idMap.get(edge.fromNodeId) ?? edge.fromNodeId,
                        toNodeId: idMap.get(edge.toNodeId)!,
                    }));
                return commitHostTransaction(canvas, [
                    ...clonedNodes.map((item) => ({ type: "add_node" as const, node: item })),
                    ...connections.map((connection) => ({ type: "connect_nodes" as const, connection })),
                ], { selection: { nodeIds: [id], connectionId: null } });
            };
            if (canvasNodeMedia(clonedNodes).length) {
                for (const item of clonedNodes) item.metadata = structuredClone(item.metadata);
                const controller = new AbortController();
                const signal = AbortSignal.any([context.signal, session.signal, controller.signal]);
                const off = session.on("document.committed", (event) => {
                    if (event.removedNodeIds?.includes(nodeId) || session.getSnapshot().nodes.find((item) => item.id === nodeId)?.type !== source.type) controller.abort(new PluginError("PLUGIN_NOT_FOUND"));
                });
                try {
                    signal.throwIfAborted();
                    commit();
                }
                finally { off(); }
            } else commit();
            context.signal.throwIfAborted();
            if (session.signal.aborted) throw new PluginError("PLUGIN_PROJECT_CHANGED");
            const openPanelOptions = { scope: context.scope, signal: context.signal, session };
            if (source.type !== CanvasNodeType.Group && canExecuteCommand(nodeOpenPanel, { nodeId: id }, openPanelOptions)) {
                await executeCommand(nodeOpenPanel, { nodeId: id }, openPanelOptions);
            }
            context.signal.throwIfAborted();
            return context.canvas!.getSnapshot();
        },
    };
    const disposers = [...contributions, duplicate].map((value) => builtinPlugin.extensions.contribute(commands, { id: value.command.id, value }));
    return () => { for (const dispose of disposers) dispose(); };
}
