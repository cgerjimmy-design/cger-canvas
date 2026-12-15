import { missingOrder, pendingVideoDownload } from "@workbench/lib/canvas/canvas-generation-helpers";
import { useVideoProgress, videoProgressKey } from "@workbench/stores/canvas/use-video-progress";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { Music2, RefreshCw, Video } from "lucide-react";
import type { CanvasNodeContentProps } from "@infinite-canvas/plugin-sdk";
import { nodeRetry } from "@infinite-canvas/plugin-sdk/builtin";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { MediaPlayer } from "@workbench/components/media-player";
import { hasNodeMedia } from "@workbench/lib/media-source";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";

export function MediaContent({ ctx }: CanvasNodeContentProps) {
    const { node, theme } = ctx;
    const video = node.type === CanvasNodeType.Video;
    const key = videoProgressKey(ctx.scope.projectId ?? "", node.id);
    const progress = useVideoProgress((state) => state.get(key));
    if (node.metadata?.status === "loading") return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.activeStroke }}>
            <div className="size-10 animate-spin rounded-full border-2" style={{ borderColor: theme.node.stroke, borderTopColor: theme.node.activeStroke }} />
            <span role="status" className="text-xs">{progress?.label ?? (node.metadata.webVideoSubmissionId ? "正在提交，等待接单" : "生成中")}</span>
            {progress?.label.startsWith("待核对") && node.metadata.webVideoTask?.id.startsWith("job_") && (
                <span className="select-text break-all px-3 font-mono text-[11px]" onMouseDown={e => e.stopPropagation()}>{node.metadata.webVideoTask.id}</span>
            )}
            {progress?.refresh !== undefined ? (
                <button
                    type="button"
                    data-canvas-no-zoom
                    className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ color: theme.node.text }}
                    title="只查询当前任务，不重新生成"
                    disabled={!progress.refresh}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => { event.stopPropagation(); progress.refresh?.(); }}
                >
                    <RefreshCw className={progress.refresh ? "size-3.5" : "size-3.5 animate-spin"} />立即查询
                </button>
            ) : Boolean(node.metadata.tasks?.length || node.metadata.webVideoTask) ? (
                <button
                    type="button"
                    data-canvas-no-zoom
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs hover:bg-black/5 dark:hover:bg-white/10"
                    style={{ borderColor: theme.toolbar.border, color: theme.node.text }}
                    title="主动拉取原任务最新状态并同步回显，不会重新下单扣费"
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                        event.stopPropagation();
                        void hostActions.canvasSyncTasks({ nodeId: node.id }).catch((err) => {
                            if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(err), workbenchMessageOptions.error);
                        });
                    }}
                >
                    <RefreshCw className="size-3.5" />同步状态
                </button>
            ) : null}
        </div>
    );
    const paused = node.metadata?.webVideoTask?.paused && !hasNodeMedia(node);
    if (node.metadata && (paused || (node.metadata.status === "error" && !node.metadata.googleMusic))) return (
        <div className="flex max-w-[260px] flex-col items-center gap-3 px-5 text-center">
            {paused
                ? <span className="text-xs" style={{ color: theme.node.text }}>已暂停查询，原任务可能仍在生成</span>
                : <div className="text-xs leading-5 text-red-300">{node.metadata.errorDetails || "生成失败"}</div>}
            <button
                type="button"
                className="inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:scale-[1.02]"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onClick={(event) => {
                    event.stopPropagation();
                    void ctx.commands.execute(nodeRetry, { nodeId: node.id }, { scope: ctx.scope }).catch((error) => {
                        if (!ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
                    });
                }}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <RefreshCw className="size-3.5" />
                {pendingVideoDownload(node) ? "继续下载" : missingOrder(node) ? "找回原单" : paused ? "恢复查询" : node.metadata.webVideoTask || node.metadata.tasks?.length ? "查询原任务" : video ? "重新生成" : "重试"}
            </button>
        </div>
    );
    const resource = readNodeResource(node, "render", ctx.scope);
    if (!resource || (resource.kind !== "video" && resource.kind !== "audio") || !(resource.storageKey || resource.url)) return (
        <div className={`flex h-full w-full flex-col items-center justify-center ${video ? "gap-3" : "gap-2"}`} style={{ color: theme.node.placeholder }}>
            {video ? <Video className="size-7 opacity-35" /> : <Music2 className="size-7 opacity-35" />}
            <span className="text-sm">{video ? "空视频节点" : node.metadata?.googleMusic ? (node.metadata.googleMusic.waiting ? "把下载的音乐拖到这里" : "Google 音乐 · Lyria") : "空音频节点"}</span>
        </div>
    );
    const source = { kind: resource.kind, storageKey: resource.storageKey, url: resource.url, signal: resource.signal };
    const canvas = { projectId: ctx.getSnapshot().projectId, nodeId: node.id, contributionId: resource.contributionId };
    if (resource.kind === "video") return <MediaPlayer source={source} read={ctx.media.read} canvas={canvas} className="h-full w-full rounded-[18px] bg-black object-contain" />;
    return (
        <div className="flex h-full w-full flex-col justify-center gap-3 px-4" style={{ background: theme.node.fill, color: theme.node.text }}>
            <div className="flex min-w-0 items-center gap-2 text-sm opacity-70">
                <Music2 className="size-4 shrink-0" />
                <span className="truncate">{node.metadata?.googleMusic ? "Google 音乐 · Lyria" : "音频"}</span>
            </div>
            <MediaPlayer source={source} read={ctx.media.read} canvas={canvas} className="w-full" />
        </div>
    );
}
