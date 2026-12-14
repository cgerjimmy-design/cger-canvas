import { assetKindLabels } from "@workbench/constant/labels";
import { useRef, useLayoutEffect, useEffect, useMemo, useState, type ReactNode } from "react";
import { CanvasDialog } from "./canvas-dialog";
import { CanvasSegments } from "./canvas-segments";
import { attachNode } from "../agent/canvas-attachments";
import {hostActions} from "@workbench/lib/canvas/host-actions";
import type { BindingAction } from "./shots/node-binding";
import { useLinks } from "./shots/project-book";
import { PenLine, Bot, CopyPlus, Ellipsis, Scissors, UserRound, MapPin, BookOpen, Mic2, AudioLines, Clapperboard } from "lucide-react";

import { canvasThemes } from "@workbench/lib/canvas-theme";
import { getNodeDefinition, readNodeResource } from "@workbench/lib/canvas/node-registry";
import { formatBytes, getDataUrlByteSize } from "@workbench/lib/image-utils";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ViewportTransform } from "@workbench/types/canvas";
import type { CanvasNodeToolbarItem, PluginMenuItem } from "@infinite-canvas/plugin-sdk";
import { CanvasToolbarContent } from "./canvas-toolbar-content";
import { ImageToolSettingsModal } from "./canvas-image-toolbar-settings-modal";
import { IMAGE_TOOLBAR_PREFERENCES_KEY, isImageToolbarToolVisible, type ImageToolbarPreferences } from "./canvas-image-toolbar-preferences";

type CanvasNodeHoverToolbarProps = {
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    onKeep: (nodeId: string) => void;
    onLeave: () => void;
    onVersion?: (id: string) => void;
    onSound:(id:string,mode:"voice"|"trim")=>void;
    onBind: (node:string,action:BindingAction)=>void;
    onEdit?: (node: string) => void;
    extraTools?: CanvasNodeToolbarItem[];
};

export function CanvasNodeHoverToolbar({ node, viewport, onKeep, onLeave, onSound, onBind, onEdit, onVersion, extraTools = [] }: CanvasNodeHoverToolbarProps) {
    const [preferences, setPreferences] = useState<ImageToolbarPreferences>(() => {
        const stored = window.localStorage.getItem(IMAGE_TOOLBAR_PREFERENCES_KEY);
        return stored ? JSON.parse(stored) : { visibility: {}, showLabels: false };
    });
    const [draftPreferences, setDraftPreferences] = useState(preferences);
    const [imageToolSettingsOpen, setImageToolSettingsOpen] = useState(false);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    useEffect(() => {
        setImageToolSettingsOpen(false);
    }, [node?.id]);

    const links=useLinks(node?.id??"");
    const bar = useRef<HTMLDivElement>(null);
    const [space, measure] = useState({width:0, available:0});
    useLayoutEffect(() => {
        const el = bar.current, parent = el?.parentElement;
        if (!el || !parent) return;
        const observer = new ResizeObserver(() => measure({width:el.offsetWidth,available:parent.clientWidth}));
        observer.observe(el);
        observer.observe(parent);
        return () => observer.disconnect();
    }, [node?.id]);
    if (!node) return null;

    const activeNode = node;
    const center = viewport.x + (node.position.x + node.width / 2) * viewport.k;
    const edge = space.width / 2 + 8;
    const left = space.available ? Math.max(edge, Math.min(center, space.available - edge)) : center;
    const top = viewport.y + node.position.y * viewport.k - 14;
    const isImage = node.type === CanvasNodeType.Image;
    const hasImage = isImage && readNodeResource(node, "render")?.kind === "image";

    function openImageToolSettings() {
        onKeep(activeNode.id);
        setDraftPreferences(preferences);
        setImageToolSettingsOpen(true);
    }

    const hasAudio=node.type==="audio"&&readNodeResource(node,"render")?.kind==="audio";
    const toolbarTools: PluginMenuItem[] = [
        { id:"builtin:voice",type:"action",title:"分离人声",showLabel:true,icon:<AudioLines/>,hidden:!hasAudio&&!(node.type==="video"&&readNodeResource(node,"render")?.kind==="video"),run:()=>onSound(activeNode.id,"voice") },
        { id:"builtin:trim",type:"action",title:"音频修剪",showLabel:true,icon:<Scissors/>,hidden:!hasAudio,run:()=>onSound(activeNode.id,"trim") },
        { id:"builtin:bind-person",type:"action",title:"绑定主体",showLabel:true,icon:<UserRound/>,active:links?.some(l=>l.group==="people"),hidden:!hasImage,run:()=>onBind(activeNode.id,"people") },
        { id:"builtin:bind-scene",type:"action",title:"绑定场景",showLabel:true,icon:<MapPin/>,active:links?.some(l=>l.group==="places"),hidden:!hasImage,run:()=>onBind(activeNode.id,"places") },
        { id:"builtin:bind-voice",type:"action",title:"绑定音色",showLabel:true,icon:<Mic2/>,active:!!links?.length,hidden:!hasAudio,run:()=>onBind(activeNode.id,"voice") },
        { id:"builtin:profiles",type:"action",title:"引用档案",showLabel:true,icon:<BookOpen/>,hidden:!(isImage||node.type==="video"),run:()=>onBind(activeNode.id,"use") },
        { id:"builtin:agent-reference",type:"action",title:"加入 Agent",showLabel:true,icon:<Bot/>,hidden:!(hasImage||node.type==="video"&&!!readNodeResource(node,"render")),run:async()=>{await attachNode(activeNode.id)} },
        { id:"builtin:mark",type:"action",title:"标注",showLabel:true,icon:<PenLine/>,hidden:!hasImage,run:()=>hostActions.nodeOpenImageEditor({nodeId:activeNode.id,tool:"mark"}) },
        { id: "builtin:edit", type: "action", title: node.type === "video" ? "截帧 · 剪辑" : "剪辑", icon: <Clapperboard/>, hidden: !onEdit || !["video","audio"].includes(node.type) || !readNodeResource(node,"render"), run: () => onEdit?.(activeNode.id) },
        { id: "builtin:variant", type: "action", title: "另建版本", tooltip: "另建版本，保留原片和输入连线", icon: <CopyPlus />, hidden: !onVersion || !(hasImage || (node.type === "video" && !!readNodeResource(node, "render"))), run: () => onVersion?.(activeNode.id) },
        ...extraTools.map((tool): PluginMenuItem => ({ id: tool.id, type: "action", title: tool.label, tooltip: tool.title, icon: tool.icon, active: tool.active, danger: tool.danger, disabled: tool.disabled, hidden: isImage && !isImageToolbarToolVisible(tool, preferences.visibility), run: tool.onClick })),
        { id: "builtin:more", type: "action", title: "更多", tooltip: "配置快捷工具", icon: <Ellipsis />, hidden: !hasImage, active: imageToolSettingsOpen, run: openImageToolSettings },
    ];

    const closeImageToolSettings = () => {
        setImageToolSettingsOpen(false);
        onLeave();
    };

    const setDraftImageToolVisible = (id: string, visible: boolean) => {
        setDraftPreferences((current) => ({ ...current, visibility: { ...current.visibility, [id]: visible } }));
    };

    const saveImageToolSettings = () => {
        setPreferences(draftPreferences);
        window.localStorage.setItem(IMAGE_TOOLBAR_PREFERENCES_KEY, JSON.stringify(draftPreferences));
        closeImageToolSettings();
    };

    return (
        <>
            <div
                className="absolute z-[70] flex h-12 -translate-x-1/2 -translate-y-full items-center overflow-visible rounded-[18px] border text-[15px] shadow-lg"
                ref={bar} data-node-toolbar={node.id}
                style={{ left, top:Math.max(62,top), maxWidth:"calc(100% - 16px)", overflowX:"auto", scrollbarWidth:"none", background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onMouseEnter={() => onKeep(node.id)}
                onMouseLeave={() => {
                    if (!imageToolSettingsOpen) onLeave();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                <CanvasToolbarContent target={{ location: "canvas.nodeToolbar", nodeId: node.id }} items={toolbarTools} showLabels={!isImage || preferences.showLabels} />
            </div>
            {isImage ? (
                <ImageToolSettingsModal
                    open={imageToolSettingsOpen}
                    tools={extraTools}
                    visibility={draftPreferences.visibility}
                    showLabels={draftPreferences.showLabels}
                    onToggle={setDraftImageToolVisible}
                    onShowLabelsChange={(showLabels) => setDraftPreferences((current) => ({ ...current, showLabels }))}
                    onCancel={closeImageToolSettings}
                    onSave={saveImageToolSettings}
                />
            ) : null}
        </>
    );
}

export function CanvasNodeInfoModal({ node, open, onClose }: { node: CanvasNodeData | null; open: boolean; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    const [view, setView] = useState<"info" | "json">("info");
    const imageBytes = node?.type === CanvasNodeType.Image && node.metadata?.content ? getDataUrlByteSize(node.metadata.content) : 0;
    const batchCount = node?.type === CanvasNodeType.Image ? node.metadata?.images?.length || 0 : 0;
    const json = useMemo(() => {
        if (!node) return "";
        return JSON.stringify(
            node,
            (key, value) => {
                if (key === "content" && typeof value === "string" && value.startsWith("data:image/")) {
                    return "[base64 image]";
                }
                return value;
            },
            2,
        );
    }, [node]);

    useEffect(() => {
        if (open) setView("info");
    }, [node?.id, open]);

    return (
        <CanvasDialog title="节点信息" hideTitle width={520} open={open && Boolean(node)} onClose={onClose}>
            <div className="mb-2 flex items-center justify-between gap-4 pr-12">
                <h2 className="text-base font-semibold">节点信息</h2>
                <CanvasSegments<"info" | "json"> label="信息视图" compact value={view} onChange={setView}
                    options={[{ label: "信息", value: "info" }, { label: "JSON", value: "json" }]} />
            </div>
            {node ? (
                <div className="h-[56vh] min-h-[360px] select-text text-sm" data-canvas-shortcuts-ignore>
                    {view === "info" ? (
                        <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                            <InfoRow label="ID" value={node.id} />
                            <InfoRow label="名称" value={node.title || "未命名节点"} />
                            <InfoRow label="类型" value={node.type === CanvasNodeType.Group ? "组" : [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio, CanvasNodeType.Text].includes(node.type as CanvasNodeType) ? assetKindLabels[node.type] : getNodeDefinition(node.type)?.title || node.type} />
                            <InfoRow label="尺寸" value={`${Math.round(node.width)} x ${Math.round(node.height)}`} />
                            <InfoRow label="位置" value={`${Math.round(node.position.x)}, ${Math.round(node.position.y)}`} />
                            <InfoRow label="状态" value={node.metadata?.status || "idle"} />
                            {batchCount > 1 ? <InfoRow label="图片组" value={`${batchCount} 张`} /> : null}
                            {node.metadata?.prompt ? <InfoRow label="提示词" value={node.metadata.prompt} /> : null}
                            {node.metadata?.webVideoTask ? <InfoRow label="任务 ID" value={node.metadata.webVideoTask.id} /> : null}
                            {imageBytes ? <InfoRow label="图片大小" value={formatBytes(imageBytes)} /> : null}
                            {node.metadata?.errorDetails ? (
                                <div className="rounded-lg border p-3 text-red-400" style={{ borderColor: theme.node.stroke }}>
                                    {node.metadata.errorDetails}
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        <pre className="thin-scrollbar h-full overflow-auto rounded-lg border p-3 text-xs leading-5" style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}>
                            {json}
                        </pre>
                    )}
                </div>
            ) : null}
        </CanvasDialog>
    );
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
    return (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] gap-3">
            <span className="opacity-50">{label}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
        </div>
    );
}
