import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ChevronRight, Copy, Download, Image as ImageIcon, RefreshCw, Star, Trash2 } from "lucide-react";
import { nanoid } from "nanoid";
import type { CanvasNodeContentProps, ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { canvasApply, nodeOpenPanel, nodePreviewImage, nodeRetry } from "@infinite-canvas/plugin-sdk/builtin";
import { getPluginErrorMessage, PluginError } from "@infinite-canvas/shared/plugins";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { formatBytes } from "@workbench/lib/image-utils";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { findPersistedAssetStorageKey } from "@workbench/stores/use-asset-store";
import { loadImagePreview, previewUrlFor, readImageBlob, subscribeImagePreviews, getImagePreviewRevision } from "@workbench/services/image-storage";
import { network } from "@workbench/services/network/runtime";
import { CanvasNodeBatchFrame } from "../canvas-node-batch-frame";
import { buildImageSlotCopy, buildImageSlotRemoval, buildImageSlotSelection } from "./image-transactions";

type ImageSlot = NonNullable<NonNullable<ReadonlyCanvasNode["metadata"]>["images"]>[number];
const selectionColor = "var(--canvas-node-activeStroke, #2f80ff)";

function useResilientImagePreview(hasImage: boolean, storageKey?: string, rawUrl?: string, parentSignal?: AbortSignal, nodeId?: string) {
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const effectiveStorageKey = hasImage ? (storageKey ?? findPersistedAssetStorageKey("image", { url: rawUrl, nodeId })) : undefined;
    const cachedPreview = hasImage ? previewUrlFor(effectiveStorageKey) : undefined;
    const directUrl = hasImage && !effectiveStorageKey && rawUrl ? (/^(blob:|data:)/i.test(rawUrl) ? rawUrl : network.url(rawUrl)) : undefined;
    const [fallbackUrl, setFallbackUrl] = useState<string>();
    const [failedSource, setFailedSource] = useState<string>();
    const [loadFailed, setLoadFailed] = useState(false);
    const [retrying, setRetrying] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [autoRetries, setAutoRetries] = useState(0);

    useEffect(() => {
        setAutoRetries(0);
    }, [effectiveStorageKey, rawUrl, hasImage]);

    useEffect(() => {
        setFailedSource(undefined);
        setLoadFailed(false);
        if (!hasImage) return;
        let cancelled = false;
        const controller = new AbortController();
        const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
        let ownedObjectUrl: string | undefined;
        let autoTimer: ReturnType<typeof setTimeout> | undefined;

        void (async () => {
            if (effectiveStorageKey) {
                setRetrying(attempt > 0);
                const preview = await loadImagePreview(effectiveStorageKey).catch(() => undefined);
                if (cancelled || signal.aborted) return;
                if (preview && attempt === 0 && autoRetries === 0) {
                    setRetrying(false);
                    return;
                }
                try {
                    const blob = await readImageBlob(effectiveStorageKey, rawUrl, { signal, nodeId });
                    if (cancelled || signal.aborted) return;
                    ownedObjectUrl = URL.createObjectURL(blob);
                    setFallbackUrl(ownedObjectUrl);
                    setLoadFailed(false);
                } catch {
                    if (!cancelled && !signal.aborted) setLoadFailed(true);
                } finally {
                    if (!cancelled) setRetrying(false);
                }
            } else if ((attempt > 0 || autoRetries > 0) && rawUrl) {
                setRetrying(attempt > 0);
                try {
                    if (autoRetries > 0 && attempt === 0) {
                        await new Promise<void>((resolve) => {
                            autoTimer = setTimeout(resolve, autoRetries === 1 ? 250 : 600);
                        });
                        if (cancelled || signal.aborted) return;
                    }
                    const blob = await readImageBlob(undefined, rawUrl, { signal, nodeId });
                    if (cancelled || signal.aborted) return;
                    ownedObjectUrl = URL.createObjectURL(blob);
                    setFallbackUrl(ownedObjectUrl);
                    setLoadFailed(false);
                } catch {
                    if (!cancelled && !signal.aborted) {
                        if (autoRetries < 2 && attempt === 0) {
                            setAutoRetries((n) => n + 1);
                        } else {
                            setLoadFailed(true);
                        }
                    }
                } finally {
                    if (!cancelled) setRetrying(false);
                }
            }
        })();

        return () => {
            cancelled = true;
            if (autoTimer !== undefined) clearTimeout(autoTimer);
            controller.abort();
            setFallbackUrl(undefined);
            if (ownedObjectUrl) URL.revokeObjectURL(ownedObjectUrl);
        };
    }, [attempt, autoRetries, effectiveStorageKey, hasImage, nodeId, parentSignal, rawUrl]);

    const source = fallbackUrl ?? cachedPreview ?? directUrl;
    const isFailed = Boolean(loadFailed || (source && source === failedSource));
    const markFailed = useCallback((src: string) => {
        // 首次遇到图片瞬时未就绪或 1h 临时签名链过期时，先自动做最多 2 次短延迟无感重试 + 本地资产库回退
        setAutoRetries((count) => {
            if (count < 2) return count + 1;
            setFailedSource(src);
            setLoadFailed(true);
            return count;
        });
    }, []);
    const retry = useCallback(() => {
        setFailedSource(undefined);
        setLoadFailed(false);
        setAttempt((n) => n + 1);
    }, []);

    return { source: isFailed ? undefined : source, isFailed, retrying, markFailed, retry };
}

export function ImageContent({ ctx }: CanvasNodeContentProps) {
    const { node, theme, expanded: batchExpanded } = ctx;
    const showImageInfo = useCanvasStore((state) => state.projects.find((project) => project.id === ctx.scope.projectId)?.showImageInfo);
    const resource = readNodeResource(node, "render", ctx.scope);
    const hasImage = resource?.kind === "image";
    const info = showImageInfo && hasImage ? <ImageInfoBar node={node} /> : null;
    const primaryPreview = useResilientImagePreview(hasImage, resource?.storageKey, resource?.url, ctx.scope.signal, node.id);
    const run = async (action: () => Promise<unknown>) => {
        try { await action(); } catch (error) {
            if (!ctx.scope.signal.aborted && !(error instanceof PluginError && ["PLUGIN_INACTIVE", "PLUGIN_SCOPE_CLOSED", "PLUGIN_PROJECT_CHANGED"].includes(error.code))) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        }
    };
    const currentNode = () => {
        const current = ctx.getNode(node.id);
        if (!current) throw new PluginError("PLUGIN_NOT_FOUND");
        return current;
    };
    const onViewBatchImage = (slotId?: string) => { void run(() => ctx.commands.execute(nodePreviewImage, { nodeId: node.id, slotId }, { scope: ctx.scope })); };
    const onDownloadBatchImage = (slotId: string) => { void run(() => hostActions.nodeDownloadResource({ nodeId: node.id, slotId }, ctx.scope.signal)); };
    const onRetryBatchImage = (slotId?: string) => { void run(() => ctx.commands.execute(nodeRetry, { nodeId: node.id, slotId }, { scope: ctx.scope })); };
    const onSetBatchPrimary = (slotId: string) => { void run(() => ctx.commands.execute(canvasApply, { ops: [buildImageSlotSelection(currentNode(), slotId)] }, { scope: ctx.scope })); };
    const onDeleteBatchImage = (slotId: string) => { void run(async () => {
        const result = await ctx.commands.execute(canvasApply, { ops: [buildImageSlotRemoval(currentNode(), slotId)] }, { scope: ctx.scope });
        if ((result.nodes.find((item) => item.id === node.id)?.metadata?.images?.length || 0) < 2) ctx.setExpanded(false);
    }); };
    const onDuplicateBatchImage = (slotId: string) => { void run(async () => {
        const copy = buildImageSlotCopy(currentNode(), slotId, nanoid());
        await ctx.commands.execute(canvasApply, { ops: [{ type: "add_node", node: copy }], selection: { nodeIds: [copy.id], connectionId: null } }, { scope: ctx.scope });
        await ctx.commands.execute(nodeOpenPanel, { nodeId: copy.id }, { scope: ctx.scope });
    }); };
    const onToggleBatch = () => {
        try { ctx.setExpanded(!batchExpanded); } catch (error) { if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error); }
    };
    const images = node.metadata?.images || [];
    const batchCount = images.length;
    const isBatchRoot = batchCount > 1;
    const primaryImageId = node.metadata?.primaryImageId || images[0]?.id;
    const primaryImage = images.find((image) => image.id === primaryImageId);

    let content;
    if (!isBatchRoot && node.metadata?.status === "loading") content = (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.activeStroke }}>
            <div className="size-10 animate-spin rounded-full border-2" style={{ borderColor: theme.node.stroke, borderTopColor: theme.node.activeStroke }} />
            <span className="text-[10px] tracking-[0.2em]">生成中</span>
            {Boolean(node.metadata.tasks?.length) && (
                <button
                    type="button"
                    data-canvas-no-zoom
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ borderColor: theme.toolbar.border, color: theme.node.text }}
                    title="主动拉取原任务最新状态并同步回显，不会重新下单扣费"
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                        event.stopPropagation();
                        void run(() => hostActions.canvasSyncTasks({ nodeId: node.id }));
                    }}
                >
                    <RefreshCw className="size-3" />同步状态
                </button>
            )}
        </div>
    );
    else if (!isBatchRoot && node.metadata?.status === "error") content = (
        <div className="flex max-w-[260px] flex-col items-center gap-3 px-5 text-center">
            <div className="text-xs leading-5 text-red-300">{node.metadata.errorDetails || "生成失败"}</div>
            <button type="button" className="inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onClick={(event) => { event.stopPropagation(); onRetryBatchImage(); }} onMouseDown={(event) => event.stopPropagation()}>
                <RefreshCw className="size-3.5" />{node.metadata.tasks?.length ? "查询原任务" : "重试"}
            </button>
        </div>
    );
    else if (!isBatchRoot && !hasImage) content = <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
        <div className="flex size-14 items-center justify-center rounded-2xl" style={{ background: theme.toolbar.activeBg }}><ImageIcon className="size-6 opacity-30" /></div>
        <span className="text-[10px] tracking-[0.18em] opacity-50">空图片节点</span>
    </div>;

    else content = (
        <CanvasNodeBatchFrame batchCount={batchCount} expanded={batchExpanded}>
            {batchExpanded
                ? images
                      .filter((image) => image.id !== primaryImageId)
                      .map((image, index) => <ExpandedImageCard key={image.id} node={node} image={image} index={index} scope={ctx.scope} onView={() => onViewBatchImage(image.id)} onSetPrimary={() => onSetBatchPrimary(image.id)} onDuplicate={() => onDuplicateBatchImage(image.id)} onDownload={() => onDownloadBatchImage(image.id)} onRetry={() => onRetryBatchImage(image.id)} onDelete={() => onDeleteBatchImage(image.id)} />)
                : null}
            <div className="h-full w-full overflow-hidden rounded-3xl">
                {primaryPreview.source ? (
                    <img
                        src={primaryPreview.source}
                        alt={node.title}
                        draggable={false}
                        onDragStart={(event) => event.preventDefault()}
                        onError={() => primaryPreview.markFailed(primaryPreview.source!)}
                        className={`pointer-events-none block h-full w-full select-none ${node.metadata?.freeResize ? "object-fill" : "object-contain"}`}
                    />
                ) : hasImage ? (
                    <ImagePreviewFallback failed={primaryPreview.isFailed} retrying={primaryPreview.retrying} onRetry={primaryPreview.retry} />
                ) : (
                    <ImageSlotStatus image={primaryImage} />
                )}
            </div>
            {primaryImage?.status === "error" ? <BatchImageFailureActions placement="left" onRetry={() => onRetryBatchImage(primaryImage.id)} onDelete={() => onDeleteBatchImage(primaryImage.id)} /> : null}
            {primaryImage && hasImage ? (
                <button type="button" className="pointer-events-none absolute left-2.5 top-2.5 z-30 flex h-8 items-center gap-1 rounded-lg border px-2 text-[10px] font-medium opacity-0 shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02] group-hover/node:pointer-events-auto group-hover/node:opacity-100" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }} title="下载" onClick={(event) => (event.stopPropagation(), onDownloadBatchImage(primaryImage.id))}>
                    <Download className="size-3" />
                    下载
                </button>
            ) : null}
            {isBatchRoot ? (
                <button
                    type="button"
                    className="absolute right-2.5 top-2.5 z-30 flex h-8 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-semibold shadow-[0_6px_18px_rgba(28,25,23,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                    aria-label={batchExpanded ? "图片组已展开" : "图片组已收起"}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleBatch();
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <span className="leading-none">{`${batchCount} 张`}</span>
                    <ChevronRight className={`size-3.5 opacity-80 transition-transform ${batchExpanded ? "rotate-90" : ""}`} />
                </button>
            ) : null}
        </CanvasNodeBatchFrame>
    );
    return <div className="flex h-full w-full items-center justify-center" onDoubleClick={(event) => { if (hasImage) { event.stopPropagation(); onViewBatchImage(); } }}>
        {content}
        {info}
    </div>;
}

function ImagePreviewFallback({ failed, retrying, onRetry }: { failed: boolean; retrying: boolean; onRetry: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    return (
        <div className="flex size-full flex-col items-center justify-center gap-2.5 px-4 text-center" style={{ color: theme.node.placeholder }}>
            <ImageIcon className="size-6 opacity-45" />
            <span className="text-xs">{retrying ? "正在重新读取图片…" : failed ? "图片预览加载失败" : "正在加载图片…"}</span>
            {failed && !retrying ? (
                <button
                    type="button"
                    data-canvas-no-zoom
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:scale-[1.02]"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                        event.stopPropagation();
                        onRetry();
                    }}
                >
                    <RefreshCw className="size-3" />重新加载
                </button>
            ) : null}
        </div>
    );
}

function ExpandedImageCard({ node, image, index, scope, onView, onSetPrimary, onDuplicate, onDownload, onRetry, onDelete }: { node: ReadonlyCanvasNode; image: ImageSlot; index: number; scope: ScopeBinding; onView: () => void; onSetPrimary: () => void; onDuplicate: () => void; onDownload: () => void; onRetry: () => void; onDelete: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const resource = readNodeResource(node, "render", scope, image.id);
    const hasImage = resource?.kind === "image";
    const slotPreview = useResilientImagePreview(hasImage, resource?.storageKey, resource?.url, scope.signal, node.id);
    const count = node.metadata?.images?.length || 0;
    const columns = Math.min(count, 4);
    const rows = Math.ceil(count / columns);
    const rootSlot = (rows - 1) * columns;
    const slot = index >= rootSlot ? index + 1 : index;
    const column = slot % columns;
    const row = Math.floor(slot / columns);
    const x = column * (node.width + 18);
    const y = (row - rows + 1) * (node.height + 18);

    return (
        <div
            className={`absolute z-20 overflow-hidden rounded-3xl ${hasImage ? "" : "border shadow-[0_18px_50px_rgba(28,25,23,.18)]"}`}
            style={{
                    left: x,
                    top: y,
                    width: node.width,
                    height: node.height,
                    background: "transparent",
                    borderColor: theme.node.stroke,
                    "--batch-from-x": `${-x}px`,
                    "--batch-from-y": `${-y}px`,
                    "--batch-from-rotate": `${4 + index * 2}deg`,
                    animation: `canvas-batch-child-in 320ms ${index * 35}ms cubic-bezier(.2,.85,.18,1) both`,
                } as CSSProperties}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => {
                if (!hasImage || (event.target instanceof Element && event.target.closest("button"))) return;
                event.stopPropagation();
                onView();
            }}
        >
            {slotPreview.source ? (
                <img src={slotPreview.source} alt={node.title} draggable={false} onError={() => slotPreview.markFailed(slotPreview.source!)} className="pointer-events-none h-full w-full select-none object-contain" />
            ) : hasImage ? (
                <ImagePreviewFallback failed={slotPreview.isFailed} retrying={slotPreview.retrying} onRetry={slotPreview.retry} />
            ) : (
                <ImageSlotStatus image={image} />
            )}
            {hasImage ? (
                <div className="pointer-events-none absolute inset-x-2 top-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/node:pointer-events-auto group-hover/node:opacity-100">
                    <button type="button" className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }} title="下载" onClick={(event) => (event.stopPropagation(), onDownload())}>
                        <Download className="size-3 shrink-0" />
                        <span className="truncate">下载</span>
                    </button>
                    <button type="button" className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }} title="创建副本" onClick={(event) => (event.stopPropagation(), onDuplicate())}>
                        <Copy className="size-3 shrink-0" />
                        <span className="truncate">创建副本</span>
                    </button>
                    <button type="button" className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }} title="设为主图" onClick={(event) => (event.stopPropagation(), onSetPrimary())}>
                        <Star className="size-3 shrink-0" style={{ color: selectionColor }} />
                        <span className="truncate">设为主图</span>
                    </button>
                </div>
            ) : null}
            {image.status === "error" ? <BatchImageFailureActions placement="right" onRetry={onRetry} onDelete={onDelete} /> : null}
        </div>
    );
}

function BatchImageFailureActions({ placement, onRetry, onDelete }: { placement: "left" | "right"; onRetry: () => void; onDelete: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <div className={`absolute top-3 z-30 flex items-center gap-1.5 ${placement === "left" ? "left-3" : "right-3"}`}>
            <button type="button" className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium shadow-sm transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onClick={(event) => (event.stopPropagation(), onRetry())}>
                <RefreshCw className="size-3.5" />
                重试
            </button>
            <button type="button" className="grid size-8 place-items-center rounded-lg border shadow-sm transition hover:scale-[1.02]" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onClick={(event) => (event.stopPropagation(), onDelete())} aria-label="删除" title="删除">
                <Trash2 className="size-3.5" />
            </button>
        </div>
    );
}

function ImageSlotStatus({ image }: { image?: ImageSlot }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    const failed = image?.status === "error";
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center" style={{ background: theme.node.fill, color: failed ? theme.node.text : theme.node.activeStroke }}>
            {failed ? <span className="text-xs leading-5">{image.errorDetails || "生成失败"}</span> : <div className="size-10 animate-spin rounded-full border-2" style={{ borderColor: theme.node.stroke, borderTopColor: theme.node.activeStroke }} />}
            {!failed ? <span className="text-[10px] tracking-[0.2em]">生成中</span> : null}
        </div>
    );
}

function ImageInfoBar({ node }: { node: ReadonlyCanvasNode }) {
    const width = Math.max(1, Math.round(node.metadata?.naturalWidth || node.width || 1));
    const height = Math.max(1, Math.round(node.metadata?.naturalHeight || node.height || 1));
    const size = formatBytes(node.metadata?.bytes || 0);
    return (
        <div className="pointer-events-none absolute bottom-3 right-3 z-40 max-w-[calc(100%-24px)]">
            <span className="max-w-full truncate rounded-md bg-black/55 px-2 py-1 text-[11px] font-medium leading-none text-white backdrop-blur-sm">
                {width} x {height}
                {size ? ` · ${size}` : ""}
            </span>
        </div>
    );
}
