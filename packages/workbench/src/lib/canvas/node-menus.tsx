import {
    AlignCenterHorizontal,
    AlignCenterVertical,
    AlignEndHorizontal,
    AlignEndVertical,
    AlignHorizontalSpaceBetween,
    AlignStartHorizontal,
    AlignStartVertical,
    AlignVerticalSpaceBetween,
    ArrowUpDown,
    Group,
    ImagePlus,
    LayoutGrid,
    Link2,
    Plus,
    Trash2,
    Ungroup,
    Video,
} from "lucide-react";
import { toast } from "sonner";
import type { PluginMenuItem } from "@infinite-canvas/plugin-sdk";
import { canvasApply, canvasDeleteNodes, canvasGroupNodes, canvasUngroupNodes, menus, nodeDuplicate, nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { builtinPlugin } from "@workbench/lib/plugins/registry";
import { alignCanvasNodes, autoArrangeCanvasNodes, distributeCanvasNodes, resolveMovableUnits, type AlignMode, type DistributeAxis } from "./canvas-layout";
import { buildLinkSortedMediaOps, buildReorderNodeReferencesOps, classifyMediaLinking, resolveMediaLinkingPlan } from "./media-sort-link";
import type { CanvasSession } from "./canvas-session";

export function registerCanvasNodeMenus(session: CanvasSession) {
    return builtinPlugin.extensions.contribute(menus, {
        id: "builtin:canvas-node-actions",
        value: {
            id: "builtin:canvas-node-actions",
            locations: ["canvas.nodeContext", "canvas.connectionContext", "canvas.selectionToolbar"],
            transform: ({ ctx, canvas, target, items }) => {
                if (session.signal.aborted || canvas.projectId !== session.projectId) return items;
                const options = { scope: canvas.scope };
                if (target.location === "canvas.connectionContext") return [...items, {
                    id: "builtin:delete", type: "action", icon: <Trash2 />, title: "删除", danger: true,
                    run: () => ctx.commands.execute(canvasApply, { ops: [{ type: "delete_connections", ids: [target.connectionId] }] }, options),
                }];
                if (target.location !== "canvas.nodeContext" && target.location !== "canvas.selectionToolbar") return items;
                const nodeIds = target.location === "canvas.selectionToolbar" ? [...target.nodeIds] : [...canvas.getSelectedIds()];
                const selected = new Set(nodeIds);
                const snapshot = canvas.getSnapshot();
                const actions: PluginMenuItem[] = [];

                // 智能素材按命名自然排序一键连线 & 引用重排动作
                const linkingPlan = classifyMediaLinking(snapshot.nodes, snapshot.connections, selected);
                const mediaLinkActions: PluginMenuItem[] = [];

                if (linkingPlan.mode === "link-existing") {
                    const sourceCount = linkingPlan.sources.length;
                    const targetCount = linkingPlan.targets.length;
                    mediaLinkActions.push({
                        id: "builtin:link-sorted-to-target",
                        type: "action",
                        icon: <Link2 className="size-4" />,
                        title: "按命名连入生成节点",
                        tooltip: `将 ${sourceCount} 个素材按文件名自然排序后连入 ${targetCount} 个生成节点，并自动绑定提示词中的 @图1/@视频1/@音频1`,
                        run: async () => {
                            const latest = canvas.getSnapshot();
                            const latestPlan = resolveMediaLinkingPlan(latest.nodes, latest.connections, new Set(latest.selection.nodeIds));
                            if (latestPlan.mode !== "link-existing") return;
                            const built = buildLinkSortedMediaOps(latest, {
                                sourceNodeIds: latestPlan.sources.map((n) => n.id),
                                targetNodeIds: latestPlan.targets.map((n) => n.id),
                            });
                            if (!built.ops.length) {
                                toast.info("已按文件名顺序连好素材，无需调整", workbenchMessageOptions.info);
                                return;
                            }
                            await ctx.commands.execute(canvasApply, {
                                ops: built.ops,
                                selection: built.targetNodeIds.length === 1 ? { nodeIds: built.targetNodeIds, connectionId: null } : undefined,
                            }, options);
                            if (built.targetNodeIds.length === 1 && ctx.commands.canExecute(nodeOpenPanel, { nodeId: built.targetNodeIds[0] }, options)) {
                                await ctx.commands.execute(nodeOpenPanel, { nodeId: built.targetNodeIds[0] }, options).catch(() => undefined);
                            }
                            toast.success(`已按文件名自然排序连入 ${built.linkedSourceIds.length} 个素材`, workbenchMessageOptions.success);
                        },
                    });
                } else if (linkingPlan.mode === "create-target" && (target.location === "canvas.selectionToolbar" ? linkingPlan.sources.length >= 2 : linkingPlan.sources.length >= 1)) {
                    const runCreateAndLink = async (createTargetType: CanvasNodeType.Video | CanvasNodeType.Image) => {
                        const latest = canvas.getSnapshot();
                        const sourceIds = latest.selection.nodeIds.length ? latest.selection.nodeIds : [...selected];
                        const built = buildLinkSortedMediaOps(latest, {
                            sourceNodeIds: sourceIds,
                            createTargetType,
                        });
                        if (!built.ops.length || !built.targetNodeIds.length) return;
                        const newTargetId = built.targetNodeIds[0];
                        await ctx.commands.execute(canvasApply, {
                            ops: built.ops,
                            selection: { nodeIds: [newTargetId], connectionId: null },
                        }, options);
                        if (ctx.commands.canExecute(nodeOpenPanel, { nodeId: newTargetId }, options)) {
                            await ctx.commands.execute(nodeOpenPanel, { nodeId: newTargetId }, options).catch(() => undefined);
                        }
                        toast.success(
                            `已按文件名排序将 ${built.linkedSourceIds.length} 个素材连入新${createTargetType === CanvasNodeType.Video ? "视频" : "图片"}节点`,
                            workbenchMessageOptions.success,
                        );
                    };
                    mediaLinkActions.push(
                        {
                            id: "builtin:link-sorted-new-video",
                            type: "action",
                            icon: <Video className="size-4" />,
                            title: target.location === "canvas.selectionToolbar" ? "按命名连入新视频" : "按命名连入新视频节点",
                            tooltip: "将选中素材按文件名自然排序（01 < 2 < 10 / 图一 < 图十）后一键连入新建视频生成节点",
                            run: () => runCreateAndLink(CanvasNodeType.Video),
                        },
                        {
                            id: "builtin:link-sorted-new-image",
                            type: "action",
                            icon: <ImagePlus className="size-4" />,
                            title: target.location === "canvas.selectionToolbar" ? "按命名连入新图片" : "按命名连入新图片节点",
                            tooltip: "将选中素材按文件名自然排序后一键连入新建图片生成节点",
                            run: () => runCreateAndLink(CanvasNodeType.Image),
                        },
                    );
                }

                if (target.location === "canvas.nodeContext") {
                    const incomingCount = snapshot.connections.filter((c) => c.toNodeId === target.nodeId).length;
                    if (incomingCount >= 2) {
                        mediaLinkActions.push({
                            id: "builtin:reorder-references-by-name",
                            type: "action",
                            icon: <ArrowUpDown className="size-4" />,
                            title: "按命名重排引用顺序",
                            tooltip: "将该节点已连入的全部参考素材按文件名自然排序重排编号，并同步绑定提示词中的 @图1/@视频1/@音频1",
                            run: async () => {
                                const latest = canvas.getSnapshot();
                                const reordered = buildReorderNodeReferencesOps(latest, target.nodeId);
                                if (!reordered.changed) {
                                    toast.info("当前参考素材已按文件名顺序排列", workbenchMessageOptions.info);
                                    return;
                                }
                                await ctx.commands.execute(canvasApply, { ops: reordered.ops }, options);
                                toast.success("已按文件名自然排序重排参考编号", workbenchMessageOptions.success);
                            },
                        });
                    }
                }

                for (const [command, title, tooltip, Icon] of [[canvasGroupNodes, "打组", "用组节点包住选中节点", Group], [canvasUngroupNodes, "解散组", "取消节点分组", Ungroup]] as const) {
                    if (!ctx.commands.canExecute(command, { nodeIds }, options)) continue;
                    actions.push({
                        id: command === canvasGroupNodes ? "builtin:group" : "builtin:ungroup",
                        type: "action", icon: <Icon className="size-4" />, title, tooltip,
                        run: () => {
                            if (target.location === "canvas.nodeContext") {
                                const current = canvas.getSelectedIds();
                                if (current.length !== selected.size || current.some((id) => !selected.has(id))) throw new PluginError("PLUGIN_INACTIVE");
                            }
                            return ctx.commands.execute(command, { nodeIds }, options);
                        },
                    });
                }
                if (target.location === "canvas.selectionToolbar") {
                    const movable = resolveMovableUnits(snapshot.nodes, selected);
                    const layoutActions: PluginMenuItem[] = [];
                    if (movable.length >= 2) {
                        const runAlign = (mode: AlignMode) => {
                            const latest = canvas.getSnapshot();
                            const patches = alignCanvasNodes(latest.nodes, new Set(latest.selection.nodeIds), mode);
                            if (!patches.length) return;
                            return ctx.commands.execute(canvasApply, { ops: [{ type: "move_nodes", items: patches }] }, options);
                        };
                        const alignDefs: ReadonlyArray<[AlignMode, string, typeof AlignStartVertical]> = [
                            ["left", "左对齐", AlignStartVertical],
                            ["center-x", "水平居中对齐", AlignCenterVertical],
                            ["right", "右对齐", AlignEndVertical],
                            ["top", "顶对齐", AlignStartHorizontal],
                            ["center-y", "垂直居中对齐", AlignCenterHorizontal],
                            ["bottom", "底对齐", AlignEndHorizontal],
                        ];
                        if (actions.length || mediaLinkActions.length) layoutActions.push({ id: "builtin:align:separator", type: "separator" });
                        for (const [mode, label, Icon] of alignDefs) {
                            layoutActions.push({
                                id: `builtin:align:${mode}`,
                                type: "action",
                                icon: <Icon className="size-4" />,
                                title: label,
                                tooltip: label,
                                showLabel: false,
                                run: () => runAlign(mode),
                            });
                        }
                        if (movable.length >= 3) {
                            const runDistribute = (axis: DistributeAxis) => {
                                const latest = canvas.getSnapshot();
                                const patches = distributeCanvasNodes(latest.nodes, new Set(latest.selection.nodeIds), axis);
                                if (!patches.length) return;
                                return ctx.commands.execute(canvasApply, { ops: [{ type: "move_nodes", items: patches }] }, options);
                            };
                            layoutActions.push(
                                {
                                    id: "builtin:distribute:horizontal",
                                    type: "action",
                                    icon: <AlignHorizontalSpaceBetween className="size-4" />,
                                    title: "水平等距分布",
                                    tooltip: "水平等距分布",
                                    showLabel: false,
                                    run: () => runDistribute("horizontal"),
                                },
                                {
                                    id: "builtin:distribute:vertical",
                                    type: "action",
                                    icon: <AlignVerticalSpaceBetween className="size-4" />,
                                    title: "垂直等距分布",
                                    tooltip: "垂直等距分布",
                                    showLabel: false,
                                    run: () => runDistribute("vertical"),
                                },
                            );
                        }
                        layoutActions.push(
                            { id: "builtin:auto-layout:separator", type: "separator" },
                            {
                                id: "builtin:auto-layout",
                                type: "action",
                                icon: <LayoutGrid className="size-4" />,
                                title: "整理排版",
                                tooltip: "按连线流程与网格自动整理选中节点排版",
                                run: () => {
                                    const latest = canvas.getSnapshot();
                                    const patches = autoArrangeCanvasNodes(latest.nodes, latest.connections, new Set(latest.selection.nodeIds));
                                    if (!patches.length) return;
                                    return ctx.commands.execute(canvasApply, { ops: [{ type: "move_nodes", items: patches }] }, options);
                                },
                            },
                        );
                    }
                    const leading = [
                        ...mediaLinkActions,
                        ...(mediaLinkActions.length && actions.length ? [{ id: "builtin:media-link:separator", type: "separator" as const }] : []),
                        ...actions,
                    ];
                    return [...leading, ...layoutActions, ...(items.length && (leading.length || layoutActions.length) ? [{ id: "builtin:selection-items:separator", type: "separator" as const }] : []), ...items];
                }
                return [
                    ...mediaLinkActions,
                    ...(mediaLinkActions.length ? [{ id: "builtin:context-media-link:separator", type: "separator" as const }] : []),
                    ...actions,
                    {
                        id: "builtin:duplicate", type: "action", icon: <Plus />, title: "复制",
                        disabled: !ctx.commands.canExecute(nodeDuplicate, { nodeId: target.nodeId }, options),
                        run: () => ctx.commands.execute(nodeDuplicate, { nodeId: target.nodeId }, options),
                    },
                    ...items,
                    {
                        id: "builtin:delete", type: "action", icon: <Trash2 />, title: "删除", danger: true,
                        disabled: !ctx.commands.canExecute(canvasDeleteNodes, { nodeIds: [target.nodeId] }, options),
                        run: () => ctx.commands.execute(canvasDeleteNodes, { nodeIds: [target.nodeId] }, options),
                    },
                ];
            },
        },
    });
}
