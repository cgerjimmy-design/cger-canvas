import "./prompt-panel.css";
import { NodeMemory } from "../agent/project-memory";
import { usePromptResize } from "./prompt-resize";
import { VideoReview } from "./video-review";
import { videoRequestPlan } from "@workbench/services/api/video";
import { videoContext } from "./canvas-node-generation";
import { useVideoPrice } from "@workbench/lib/canvas/use-video-price";
import { planSpec } from "@workbench/lib/canvas/generation-reservation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CanvasSegments } from "./canvas-segments";
import { GoogleMusic } from "./google-music";
import { ArrowUp, LoaderCircle, Maximize2, Square } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

import { ModelPicker } from "@workbench/components/model-picker";
import { defaultConfig, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { computeMediaSize, inferMediaScale } from "@workbench/lib/media-size";
import { getNodeDefinition } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { type CanvasGenerationMode, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasNodeContext, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { canvasApply, canvasFocusNode, nodeGenerate, nodeStop } from "@infinite-canvas/plugin-sdk/builtin";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { getPluginErrorMessage, PluginError } from "@infinite-canvas/shared/plugins";
import { buildNodeMentionReferences } from "@workbench/lib/canvas/canvas-resource-references";
import { bindMentions } from "@workbench/lib/canvas/linked-media";
import { buildReorderNodeReferencesOps } from "@workbench/lib/canvas/media-sort-link";
import { applyNodeConfigPatch } from "@workbench/lib/canvas/canvas-node-factory";
import { isNodeGenerationStopped } from "@workbench/lib/canvas/confirm-node-stop";
import { CanvasNodeReferenceBar } from "./canvas-node-reference-bar";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    ctx: CanvasNodeContext;
    generation: Pick<CanvasNodeContext, "scope" | "commands">;
    mode: CanvasNodeGenerationMode;
    onImageSettingsOpenChange?: (open: boolean) => void;
};

export function CanvasNodePromptPanel({ ctx, generation, mode, onImageSettingsOpenChange }: CanvasNodePromptPanelProps) {
    const { node, isGenerating: isRunning } = ctx;
    const { nodes, connections } = useSyncExternalStore(ctx.subscribe, ctx.getSnapshot);
    const connectedNodes = ctx.getUpstream();
    const mentionReferences = mode === "video" && node.metadata?.videoPromptPolicy === "saved" ? [] : buildNodeMentionReferences(node, nodes, connections, ctx.scope)
        .filter(r => mode === "video" || r.kind === "text" || (mode !== "audio" && r.kind === "image"));
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const fixedRatio = mode === "image" ? getNodeDefinition(node.type)?.useBuiltinPanel?.imageAspectRatio : undefined;
    const nodeConfig = buildNodeConfig(globalConfig, node, mode);
    // 固定宽高比的节点只保留分辨率选择，尺寸统一按该比例换算，一次生成一张。
    const config = fixedRatio ? { ...nodeConfig, size: computeMediaSize(inferMediaScale(nodeConfig.size) === "auto" ? "2k" : inferMediaScale(nodeConfig.size), fixedRatio), count: "1" } : nodeConfig;
    const resize = usePromptResize(() => {
        if (!ctx.scope.signal.aborted) void ctx.commands.execute(canvasFocusNode, {nodeId: node.id}, {scope:ctx.scope}).catch(()=>{});
    });
    const hasTextContent = mode === "text" && Boolean(node.metadata?.content);
    const hasImageContent = mode === "image" && Boolean(node.metadata?.storageKey || node.metadata?.content);
    const canUseReferences = mentionReferences.some((reference) => reference.nodeId !== node.id && (mode === "audio" ? reference.kind === "text" : mode !== "text" || reference.kind === "text" || reference.kind === "image"));
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
    const [review, setReview] = useState(false);
    const video = mode === "video" ? videoContext(node, nodes, connections, prompt, "render", ctx.scope) : undefined;
    const plan = video && videoRequestPlan(config, video.prompt, video.referenceImages, video.referenceVideos, video.referenceAudios);
    const media = video && { images: video.imageCount, videos: video.videoCount, audios: video.audioCount };
    const price = useVideoPrice(config, plan?.cger ? planSpec(plan) : undefined);
    const music = mode === "audio" && node.type === "audio" && node.metadata?.googleMusic;
    const musicLink = useRef<HTMLAnchorElement>(null);
    const [expanded, setExpanded] = useState(false);
    const report = (error: unknown) => { if (!ctx.scope.signal.aborted) void toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error); };
    const onConfigChange = (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        const current = ctx.getNode(nodeId);
        if (!current) return;
        const next = applyNodeConfigPatch(structuredClone(current) as CanvasNodeData, patch);
        const size = next.width !== current.width || next.height !== current.height ? { width: next.width, height: next.height, position: next.position } : undefined;
        void ctx.commands.execute(canvasApply, { ops: [{ type: "update_node", id: nodeId, metadata: patch, patch: size }] }, { scope: ctx.scope }).catch(report);
    };
    const onStartReferenceSelection = (nodeId: string) => { void hostActions.nodeSelectReferences({ nodeId }, ctx.scope.signal).catch(report); };
    const onDisconnectReference = (fromNodeId: string, toNodeId: string) => {
        const ids = ctx.getConnections().filter((edge) => edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId).map((edge) => edge.id);
        void ctx.commands.execute(canvasApply, { ops: [{ type: "delete_connections", ids }] }, { scope: ctx.scope }).catch(report);
    };
    const onSortReferences = (targetId: string) => {
        const snapshot = ctx.getSnapshot();
        const reordered = buildReorderNodeReferencesOps(snapshot, targetId);
        if (!reordered.changed) {
            toast.info("当前参考素材已按文件名顺序排列", workbenchMessageOptions.info);
            return;
        }
        void ctx.commands.execute(canvasApply, { ops: reordered.ops }, { scope: ctx.scope })
            .then(() => {
                if (reordered.boundPrompt !== undefined) setPrompt(reordered.boundPrompt);
                toast.success("已按文件名自然排序重排参考编号", workbenchMessageOptions.success);
            })
            .catch(report);
    };

    // A profile insertion or its undo can change this draft without switching nodes.
    useEffect(() => {
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id, node.metadata?.composerContent]);

    // 先写好含 @图 1 / @视频 1 / @音频 1 的提示词草稿，后续连入新素材时自动将对应序号转换为真实资源引用芯片！
    const mentionSignature = mentionReferences.map((r) => `${r.nodeId}:${r.label}`).join(";");
    useEffect(() => {
        if (!prompt || !mentionReferences.length || ctx.scope.signal.aborted) return;
        const bound = bindMentions(prompt, mentionReferences);
        if (bound !== prompt) {
            setPrompt(bound);
            onConfigChange(node.id, { composerContent: bound });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mentionSignature, node.id]);

    const updatePrompt = (value: string) => {
        setPrompt(value);
        onConfigChange(node.id, { composerContent: value });
    };

    const submit = () => {
        if (music) { musicLink.current?.click(); return; }
        if (video && (video.errors.length || plan?.errors.length)) { setReview(true); return; }
        const text = prompt;
        if ((!text && !canUseReferences) || isRunning || ctx.scope.signal.aborted) return;
        void generation.commands.execute(nodeGenerate, { nodeId: node.id, mode, prompt: text }, { scope: generation.scope }).catch((error) => {
            if (ctx.scope.signal.aborted && error instanceof PluginError && error.code === "PLUGIN_INACTIVE") return;
            if (!generation.scope.signal.aborted && !isNodeGenerationStopped(error)) {
                toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
            }
        });
    };

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    const promptPlaceholder = music ? "写下配乐的情绪、乐器和节奏，或用 @ 引用连线文本" : ({ "image": "描述要生成的图片内容", "video": "描述要生成的视频内容", "audio": "描述要生成的音频内容", "text": "请输入你想要生成的文本内容", "editImage": "请输入你想要把这张图修改成什么", "editText": "请输入你想要将本段文本修改成什么" } as Record<string, string>)[mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode];

    return (
        <div
            data-canvas-no-zoom
            ref={resize.panel}
            className="canvas-composer rounded-2xl border p-3 shadow-2xl backdrop-blur"
            style={{ width: resize.size?.width, background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            {mode === "audio" && node.type === "audio" && (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <CanvasSegments compact label="音频来源" value={music ? "music" : "key"}
                        options={[{ value:"key",label:"渠道 Key" },{ value:"music",label:"Google 音乐",disabled:isRunning || !!node.metadata?.tasks?.length }]}
                        onChange={value => onConfigChange(node.id, { googleMusic: value === "music" ? {} : null })} />
                    {music && <span className="text-xs opacity-75">Lyria · Google 订阅</span>}
                </div>
            )}
            <div className="composer-head">
                <div>
            <CanvasNodeReferenceBar references={mentionReferences} nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={onStartReferenceSelection} onSortReferences={onSortReferences} />
                </div>
                    <Tooltip><TooltipTrigger asChild>
                        <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 rounded-full" style={{ color: theme.node.text }} onClick={openExpandedEditor} aria-label="放大编辑"><Maximize2 className="size-3.5" /></Button>
                    </TooltipTrigger><TooltipContent>放大编辑</TooltipContent></Tooltip>
                    <CanvasPromptLibrary onSelect={updatePrompt} />
                    {ctx.scope.projectId && !isRunning && <NodeMemory key={node.id} project={ctx.scope.projectId} prompt={prompt} fill={updatePrompt} />}
            </div>
            {video && plan && <VideoReview hasSaved={!!node.metadata?.references?.length} submission={node.metadata?.lastVideoCheckId} video={video} plan={plan} open={review} show={setReview}
                change={videoPromptPolicy => onConfigChange(node.id, { videoPromptPolicy })} />}
            <div className="composer-entry relative mt-2">
            <CanvasPromptChipInput
                value={prompt}
                references={mentionReferences}
                onChange={updatePrompt}
                onSubmit={submit}
                className="thin-scrollbar h-28 max-h-[max(160px,calc(100dvh-180px))] w-full cursor-text rounded-xl py-2 pl-1 pr-8 text-sm leading-5 outline-none"
                style={{ height:resize.size?.height, background: "transparent", color: theme.node.text }}
                placeholder={promptPlaceholder + (mentionReferences.length ? "，输入 @ 引用已连素材" : "")}
            />
            {resize.handle}
            </div>
            {music ? <GoogleMusic key={node.id} ctx={ctx} settings={music} link={musicLink} prompt={prompt} references={mentionReferences}
                fill={updatePrompt} change={googleMusic => onConfigChange(node.id, { googleMusic })} /> :
            <div className="composer-foot">
                    {mode === "image" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="image" onMissingConfig={() => openConfigDialog(true)} className="!h-9 !min-w-0 !rounded-xl !px-3 !text-[13px]" />
                            <CanvasImageSettingsPopover
                                config={config}
                                fixedRatio={fixedRatio}
                                placement="topLeft"
                                buttonClassName="!h-9 !max-w-full !justify-start !rounded-xl !px-3 !text-[13px]"
                                onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })}
                                onMissingConfig={() => openConfigDialog(true)}
                                onOpenChange={onImageSettingsOpenChange}
                            />
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="video" hasVideoReference={!!media?.videos} onMissingConfig={() => openConfigDialog(true)} className="!h-9 !min-w-0 !rounded-xl !px-3 !text-[13px]" />
                            <CanvasVideoSettingsPopover price={price} config={config} buttonClassName="!h-9 !max-w-full !justify-start !rounded-xl !px-3 !text-[13px]" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="audio" onMissingConfig={() => openConfigDialog(true)} className="!h-9 !min-w-0 !rounded-xl !px-3 !text-[13px]" />
                            <CanvasAudioSettingsPopover config={config} buttonClassName="!h-9 !max-w-full !justify-start !rounded-xl !px-3 !text-[13px]" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                        </>
                    ) : (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="text" onMissingConfig={() => openConfigDialog(true)} className="!h-9 !min-w-0 !rounded-xl !px-3 !text-[13px]" />
                            <CanvasTextSettingsPopover buttonClassName="!h-9 !max-w-full !rounded-xl !px-3 !text-[13px]" config={config} count={node.metadata?.textCount || 1} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                        </>
                    )}
                <Button
                    type="button" variant={isRunning ? "destructive" : "default"}
                    className="h-9 min-w-20 shrink-0 rounded-xl px-3.5 disabled:opacity-75"
                    disabled={!isRunning && !prompt && !canUseReferences}
                    onClick={() => (isRunning ? void ctx.commands.execute(nodeStop, { nodeId: node.id, confirm: true }, { scope: ctx.scope }).catch(report) : submit())}
                    title={isRunning ? "停止生成" : price.title}
                    aria-description={isRunning ? undefined : price.title}
                    aria-label={(isRunning ? "停止生成" : "生成")}
                >
                    <span className="flex items-center gap-1.5">
                        {isRunning ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                <Square className="size-3.5 fill-current" />
                                <span className="text-xs font-medium">停止</span>
                            </>
                        ) : (
                            <span className="flex items-center gap-2 text-[13px] font-medium leading-4">
                                <span className="inline-flex items-center gap-0.5"><ArrowUp className="size-3.5" />生成</span>
                                <span className="border-l border-current/25 pl-2 text-xs tabular-nums">{price.label}</span>
                            </span>
                        )}
                    </span>
                </Button>
            </div>}
            <CanvasDialog title="编辑提示词" open={expanded} width={760} onClose={() => setExpanded(false)}>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasNodeReferenceBar references={mentionReferences} nodeId={node.id} scope={ctx.scope} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={(nodeId) => { setExpanded(false); onStartReferenceSelection?.(nodeId); }} onSortReferences={onSortReferences} />
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        onChange={updatePrompt}
                        className="thin-scrollbar h-[52dvh] min-h-32 w-full cursor-text resize-y overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={promptPlaceholder + (mentionReferences.length ? "，输入 @ 引用已连素材" : "")}
                    />
                </div>
            </CanvasDialog>
        </div>
    );
}

function buildNodeConfig(globalConfig: AiConfig, node: ReadonlyCanvasNode, mode: CanvasNodeGenerationMode): AiConfig {
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, node.metadata?.model, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        size: node.metadata?.size || (mode === "video" ? globalConfig.videoSize : globalConfig.size) || defaultConfig.size,
        videoSize: node.metadata?.size || globalConfig.videoSize || defaultConfig.videoSize,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node.metadata?.videoMode || globalConfig.videoMode || defaultConfig.videoMode,
        audioVoice: node.metadata?.audioVoice || globalConfig.audioVoice || defaultConfig.audioVoice,
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        count: String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSize") return { size: value };
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return { audioInstructions: value };
}
