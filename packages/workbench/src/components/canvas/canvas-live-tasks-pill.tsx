import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, ChevronDown, FileText, Image as ImageIcon, LoaderCircle, LocateFixed, Music2, RefreshCw, Video, WifiOff } from "lucide-react";
import { canvasFocusNode, nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { hasResumableVideoTask, missingOrder, pendingVideoDownload } from "@workbench/lib/canvas/canvas-generation-helpers";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { getLocalSocketSnapshot, subscribeLocalSocketStatus } from "@workbench/lib/local-socket";
import { canExecuteCommand, executeCommand } from "@workbench/lib/plugins/commands";
import { models } from "@workbench/services/api/models/runtime";
import { useVideoProgress, videoProgressKey } from "@workbench/stores/canvas/use-video-progress";
import { useThemeStore } from "@workbench/stores/use-theme-store";

type TaskEntry = {
    node: CanvasNodeData;
    state: "running" | "recovering" | "attention";
    statusLabel: string;
    submittedAt?: number;
};

function formatDuration(ms: number): string {
    const secs = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function NodeKindIcon({ type }: { type: string }) {
    if (type === CanvasNodeType.Video) return <Video className="size-3.5 shrink-0" />;
    if (type === CanvasNodeType.Image) return <ImageIcon className="size-3.5 shrink-0" />;
    if (type === CanvasNodeType.Audio) return <Music2 className="size-3.5 shrink-0" />;
    return <FileText className="size-3.5 shrink-0" />;
}

export function CanvasLiveTasksPill({ session, canvasScope }: { session: CanvasSession; canvasScope: ScopeBinding }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
    const socketState = useSyncExternalStore(subscribeLocalSocketStatus, getLocalSocketSnapshot);
    const videoProgress = useVideoProgress();
    const [open, setOpen] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [now, setNow] = useState(() => Date.now());
    const rootRef = useRef<HTMLDivElement>(null);

    const entries = useMemo<TaskEntry[]>(() => {
        const localMode = Boolean(models.tasks);
        const list: TaskEntry[] = [];
        for (const node of snapshot.nodes) {
            if (node.type === CanvasNodeType.Group) continue;
            const meta = node.metadata;
            if (!meta) continue;
            const prog = videoProgress.get(videoProgressKey(session.projectId, node.id));
            const isLoading = meta.status === "loading";
            const hasLocalTasks = Boolean(meta.tasks?.length);
            const resumableWeb = hasResumableVideoTask(session.projectId, node, localMode);
            const pendingDl = pendingVideoDownload(node);
            const missing = missingOrder(node);
            const pausedWeb = Boolean(meta.webVideoTask?.paused);

            if (isLoading) {
                list.push({
                    node,
                    state: "running",
                    statusLabel: prog?.label ?? (meta.webVideoSubmissionId ? "正在提交接单" : "生成中"),
                    submittedAt: meta.generationSubmittedAt,
                });
            } else if (pendingDl || missing || hasLocalTasks || resumableWeb || pausedWeb) {
                list.push({
                    node,
                    state: pendingDl || hasLocalTasks || resumableWeb ? "recovering" : "attention",
                    statusLabel: pendingDl
                        ? "已生成 · 待补存下载"
                        : missing
                          ? "待核对原单回执"
                          : pausedWeb
                            ? "已暂停查询"
                            : "后台已就绪 · 待同步",
                    submittedAt: meta.generationSubmittedAt,
                });
            }
        }
        return list.sort((a, b) => (a.submittedAt ?? Infinity) - (b.submittedAt ?? Infinity));
    }, [session.projectId, snapshot.nodes, videoProgress]);

    const runningCount = entries.filter((e) => e.state === "running").length;
    const pendingSyncCount = entries.length - runningCount;
    const hasOfflineWarning = socketState.reconnecting && entries.length > 0;

    useEffect(() => {
        if (!runningCount) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [runningCount]);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
                setOpen(false);
            }
        };
        window.addEventListener("pointerdown", onPointerDown);
        return () => window.removeEventListener("pointerdown", onPointerDown);
    }, [open]);

    useEffect(() => {
        if (!entries.length) setOpen(false);
    }, [entries.length]);

    if (!entries.length && !socketState.reconnecting) return null;

    const longestSubmittedAt = entries.find((e) => e.state === "running" && e.submittedAt)?.submittedAt;
    const longestElapsed = longestSubmittedAt && now >= longestSubmittedAt ? formatDuration(now - longestSubmittedAt) : null;

    const triggerSync = async (nodeId?: string) => {
        if (syncing || session.signal.aborted) return;
        setSyncing(true);
        try {
            await hostActions.canvasSyncTasks(nodeId ? { nodeId } : undefined);
        } catch {
            /* handled inside syncTasksNow */
        } finally {
            setSyncing(false);
        }
    };

    const locateNode = (nodeId: string) => {
        void executeCommand(canvasFocusNode, { nodeId }, { scope: canvasScope, session }).catch(() => undefined);
        if (canExecuteCommand(nodeOpenPanel, { nodeId }, { scope: canvasScope, session })) {
            void executeCommand(nodeOpenPanel, { nodeId }, { scope: canvasScope, session }).catch(() => undefined);
        }
    };

    return (
        <div ref={rootRef} className="pointer-events-auto relative flex items-center gap-1" data-canvas-no-zoom>
            <div
                className="inline-flex h-8 items-center rounded-full border pl-2.5 pr-1 text-xs font-medium shadow-sm backdrop-blur-md"
                style={{
                    background: theme.toolbar.panel,
                    borderColor: hasOfflineWarning ? "#f59e0b" : theme.toolbar.border,
                    color: theme.node.text,
                }}
            >
                <button
                    type="button"
                    className="inline-flex items-center gap-1.5 pr-1.5 outline-none"
                    onClick={() => setOpen((v) => !v)}
                    aria-expanded={open}
                    title="查看当前画布全部在途与待同步生成任务"
                >
                    {hasOfflineWarning ? (
                        <WifiOff className="size-3.5 text-amber-500" />
                    ) : runningCount > 0 ? (
                        <LoaderCircle className="size-3.5 animate-spin" style={{ color: theme.node.activeStroke }} />
                    ) : (
                        <AlertCircle className="size-3.5 text-amber-500" />
                    )}
                    <span>
                        {hasOfflineWarning
                            ? "重连同步中"
                            : runningCount > 0
                              ? `生成中 ${runningCount}`
                              : `待同步 ${pendingSyncCount}`}
                    </span>
                    {runningCount > 0 && pendingSyncCount > 0 ? (
                        <span className="opacity-70">+{pendingSyncCount}</span>
                    ) : null}
                    {longestElapsed ? <span className="tabular-nums opacity-65">{longestElapsed}</span> : null}
                    {entries.length > 0 ? <ChevronDown className={`size-3 opacity-60 transition-transform ${open ? "rotate-180" : ""}`} /> : null}
                </button>
                <button
                    type="button"
                    disabled={syncing}
                    onClick={(event) => {
                        event.stopPropagation();
                        void triggerSync();
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] font-medium transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
                    style={{ borderColor: theme.toolbar.border, color: theme.node.text }}
                    title="主动拉取服务端任务表与原单回执并热更新上屏（绝不重复提交扣费）"
                >
                    <RefreshCw className={`size-3 ${syncing ? "animate-spin" : ""}`} />
                    <span className="hidden sm:inline">立即同步结果</span>
                </button>
            </div>

            {open && entries.length > 0 ? (
                <div
                    className="absolute right-0 top-full z-[120] mt-2 w-80 overflow-hidden rounded-2xl border p-2 shadow-2xl backdrop-blur-md"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <div className="mb-1.5 flex items-center justify-between px-2 py-1 text-xs">
                        <span className="font-semibold">在途与待回显任务（{entries.length}）</span>
                        <button
                            type="button"
                            disabled={syncing}
                            onClick={() => void triggerSync()}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
                        >
                            <RefreshCw className={`size-3 ${syncing ? "animate-spin" : ""}`} />全量对账
                        </button>
                    </div>
                    <div className="thin-scrollbar max-h-64 space-y-1 overflow-y-auto">
                        {entries.map(({ node, state, statusLabel, submittedAt }) => {
                            const elapsed = state === "running" && submittedAt && now >= submittedAt ? formatDuration(now - submittedAt) : null;
                            return (
                                <div
                                    key={node.id}
                                    className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-xs transition hover:bg-black/5 dark:hover:bg-white/10"
                                >
                                    <button
                                        type="button"
                                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                        onClick={() => locateNode(node.id)}
                                        title="点击一键定位到该节点"
                                    >
                                        <NodeKindIcon type={node.type} />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate font-medium">{node.title || node.metadata?.prompt?.slice(0, 20) || node.id}</span>
                                            <span className="block truncate text-[11px] opacity-65">
                                                {statusLabel}
                                                {elapsed ? ` · ${elapsed}` : ""}
                                            </span>
                                        </span>
                                    </button>
                                    <div className="flex shrink-0 items-center gap-1">
                                        <button
                                            type="button"
                                            className="grid size-6 place-items-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                                            title="定位节点"
                                            onClick={() => locateNode(node.id)}
                                        >
                                            <LocateFixed className="size-3.5" />
                                        </button>
                                        <button
                                            type="button"
                                            disabled={syncing}
                                            className="grid size-6 place-items-center rounded-md hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
                                            title="仅同步此节点状态（不重发扣费）"
                                            onClick={() => void triggerSync(node.id)}
                                        >
                                            <RefreshCw className={`size-3.5 ${syncing ? "animate-spin" : ""}`} />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
