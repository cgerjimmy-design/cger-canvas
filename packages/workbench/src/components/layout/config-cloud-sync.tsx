import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { saveAs } from "file-saver";
import {
    AlertTriangle,
    Check,
    Cloud,
    CloudUpload,
    Copy,
    Download,
    ExternalLink,
    History,
    Link2,
    Loader2,
    LockKeyhole,
    RefreshCw,
    RotateCcw,
    Settings2,
    ShieldCheck,
    X,
} from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { ossEndpoint } from "@infinite-canvas/model-runtime/object-storage";
import { pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { network } from "@workbench/services/network/runtime";
import { desktopBucket } from "@workbench/services/bucket-transport";
import { createCloudStorageDriver } from "@workbench/services/cloud-storage-driver";
import {
    defaultCloudSyncPreferences,
    isCloudEndpointConfigured,
    listCloudProjects,
    listProjectSnapshots,
    loadCloudSyncPreferences,
    pullCloudProject,
    resolveEffectiveEndpointConfig,
    rollbackToCloudSnapshot,
    saveCloudSyncPreferences,
    syncProjectWithCloud,
    useCloudSyncStore,
    type CloudHistorySnapshot,
    type CloudProjectSummary,
    type CloudSnapshotReason,
    type CloudSyncConflictInfo,
    type CloudSyncPreferences,
    type ConflictResolutionStrategy,
} from "@workbench/services/cloud-canvas-sync";
import {
    generateSanitizedShareHtml,
    readProjectAsShareSnapshot,
    resolveShareS3Config,
    uploadCloudShareHtml,
} from "@workbench/services/cloud-share-html";
import type { Options as ShareOptions } from "@workbench/lib/canvas/share";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { useWorkspaceConfigStore } from "@workbench/stores/use-workspace-config-store";
import { SettingsNetworkSwitch, SettingsPasswordInput } from "./settings-network-controls";
import styles from "./app-config-modal.module.css";
import "./config-network.css";

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso || "—";
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

const reasonLabels: Record<CloudSnapshotReason, string> = {
    manual: "手动同步",
    auto: "自动备份",
    "pre-rollback-guard": "回滚前保护副本",
    "conflict-guard": "冲突前保护副本",
};

export function CloudStatusDot() {
    const autoStatus = useCloudSyncStore((s) => s.autoStatus);
    const pendingConflict = useCloudSyncStore((s) => s.pendingConflict);
    const prefs = useCloudSyncStore((s) => s.preferences);
    if (pendingConflict || autoStatus === "conflict") {
        return <span aria-hidden title="检测到云端版本冲突，点击处理" className="size-2 shrink-0 rounded-full bg-red-500 ring-1 ring-background" />;
    }
    if (autoStatus === "syncing" || autoStatus === "pending") {
        return <span aria-hidden title="正在自动云备份" className="size-2 shrink-0 animate-pulse rounded-full bg-amber-500 ring-1 ring-background" />;
    }
    if (autoStatus === "synced" || (prefs.autoBackupEnabled && isCloudEndpointConfigured(prefs))) {
        return <span aria-hidden title="云端自动备份已就绪" className="size-2 shrink-0 rounded-full bg-emerald-500 ring-1 ring-background" />;
    }
    return null;
}

export function ConfigCloudSync({ signal, initialTab }: { signal?: AbortSignal; initialTab?: "sync" | "history" | "share" | "settings" }) {
    const storePrefs = useCloudSyncStore((s) => s.preferences);
    const pendingConflict = useCloudSyncStore((s) => s.pendingConflict);
    const clearStoreConflict = useCloudSyncStore((s) => s.clearConflict);
    const projects = useCanvasStore((s) => s.projects);
    const wsObjectStorage = useWorkspaceConfigStore((s) => s.objectStorage);

    const activeCanvasId = pluginProjectBinding?.projectId ?? projects[0]?.id ?? "";
    const [selectedProjectId, setSelectedProjectId] = useState<string>(activeCanvasId);
    const [tab, setTab] = useState<"sync" | "history" | "share" | "settings">(initialTab ?? "sync");
    const [prefs, setPrefs] = useState<CloudSyncPreferences>(storePrefs);

    const [busy, setBusy] = useState<string | null>(null);
    const [statusMsg, setStatusMsg] = useState("");
    const [errorMsg, setErrorMsg] = useState("");
    const [conflict, setConflict] = useState<CloudSyncConflictInfo | null>(pendingConflict);

    const [cloudProjects, setCloudProjects] = useState<CloudProjectSummary[]>([]);
    const [cloudLoaded, setCloudLoaded] = useState(false);
    const [snapshots, setSnapshots] = useState<CloudHistorySnapshot[]>([]);
    const [historyLoadedFor, setHistoryLoadedFor] = useState("");

    const [shareOpt, setShareOpt] = useState<ShareOptions>({ scope: "all", text: true, prompt: false, params: false });
    const [shareUrl, setShareUrl] = useState("");
    const [shareHint, setShareHint] = useState("");
    const [shareCopied, setShareCopied] = useState(false);

    const opController = useRef<AbortController | null>(null);
    useEffect(() => () => opController.current?.abort(), []);

    useEffect(() => {
        if (initialTab) setTab(initialTab);
    }, [initialTab]);

    useEffect(() => {
        if (pendingConflict) setConflict(pendingConflict);
    }, [pendingConflict]);

    useEffect(() => {
        if (!selectedProjectId && (activeCanvasId || projects[0]?.id)) {
            setSelectedProjectId(activeCanvasId || projects[0]?.id || "");
        }
    }, [activeCanvasId, projects, selectedProjectId]);

    useEffect(() => {
        let alive = true;
        void loadCloudSyncPreferences().then((loaded) => {
            if (alive && !signal?.aborted) setPrefs(loaded);
        });
        return () => {
            alive = false;
        };
    }, [signal]);

    const configured = useMemo(() => isCloudEndpointConfigured(prefs), [prefs, wsObjectStorage]);
    const currentProject = projects.find((p) => p.id === selectedProjectId) ?? null;

    const proxyBadge = useMemo(() => {
        if (network.kind === "server") return "本地服务端免 CORS 安全代理已启用（无需配置存储桶跨域）";
        if (desktopBucket) return "桌面原生存储桥接已启用";
        if (useConfigStore.getState().config.proxyEnabled) return "本地代理转发已启用（免配存储桶 CORS）";
        return "纯浏览器直连模式（需存储桶开放当前站点 CORS 跨域规则）";
    }, []);

    function beginOp(): AbortSignal {
        opController.current?.abort();
        const ctrl = new AbortController();
        opController.current = ctrl;
        return signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    }

    const persistPrefs = useCallback(async (next: CloudSyncPreferences, silent = false) => {
        setPrefs(next);
        try {
            await saveCloudSyncPreferences(next);
            if (!silent) {
                setErrorMsg("");
                setStatusMsg("云同步配置已保存在本机安全存储（不会随画布导出）。");
            }
        } catch {
            if (!silent) setErrorMsg("保存云同步配置失败，请检查本机存储空间。");
        }
    }, []);

    const refreshCloudList = useCallback(async (customPrefs?: CloudSyncPreferences) => {
        const activePrefs = customPrefs ?? prefs;
        if (!isCloudEndpointConfigured(activePrefs)) return;
        const opSignal = beginOp();
        setBusy("list");
        setErrorMsg("");
        setStatusMsg("正在读取云端画布列表…");
        try {
            const list = await listCloudProjects({ prefs: activePrefs, signal: opSignal });
            if (opSignal.aborted) return;
            setCloudProjects(list);
            setCloudLoaded(true);
            setStatusMsg(list.length ? `已发现 ${list.length} 张云端画布。` : "云端目录暂无画布，点击「同步当前画布」即可上传首份备份。");
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "读取云端画布列表失败。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }, [prefs]);

    const refreshHistoryList = useCallback(async (targetId = selectedProjectId, customPrefs?: CloudSyncPreferences) => {
        const activePrefs = customPrefs ?? prefs;
        if (!targetId || !isCloudEndpointConfigured(activePrefs)) return;
        const opSignal = beginOp();
        setBusy("history");
        setErrorMsg("");
        setStatusMsg("正在加载云端历史版本快照…");
        try {
            const list = await listProjectSnapshots({ projectId: targetId, prefs: activePrefs, signal: opSignal });
            if (opSignal.aborted) return;
            setSnapshots(list);
            setHistoryLoadedFor(targetId);
            setStatusMsg(list.length ? `已加载最近 ${list.length} 个云端历史快照。` : "该画布暂无云端历史快照，执行一次云同步后将自动生成。");
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "读取历史版本列表失败。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }, [prefs, selectedProjectId]);

    useEffect(() => {
        if (tab === "history" && selectedProjectId && configured && historyLoadedFor !== selectedProjectId && !busy) {
            void refreshHistoryList(selectedProjectId);
        }
    }, [busy, configured, historyLoadedFor, refreshHistoryList, selectedProjectId, tab]);

    async function handleTestConnection() {
        const opSignal = beginOp();
        setBusy("test");
        setErrorMsg("");
        setStatusMsg("正在保存配置并执行读写探测…");
        try {
            await saveCloudSyncPreferences(prefs);
            const driver = createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs));
            const res = await driver.testConnection(opSignal);
            if (opSignal.aborted) return;
            setStatusMsg(res.message);
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "连接测试失败，请检查配置。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }

    async function handleSyncProject(strategy: ConflictResolutionStrategy = "check", targetProjectId = selectedProjectId) {
        if (!targetProjectId) {
            setErrorMsg("当前没有可同步的本地画布。");
            return;
        }
        const opSignal = beginOp();
        setBusy("sync");
        setErrorMsg("");
        setStatusMsg("正在准备同步…");
        try {
            await saveCloudSyncPreferences(prefs);
            const res = await syncProjectWithCloud({
                projectId: targetProjectId,
                prefs,
                strategy,
                reason: "manual",
                signal: opSignal,
                onProgress: (stage) => {
                    if (!opSignal.aborted) setStatusMsg(stage);
                },
            });
            if (opSignal.aborted) return;
            if (res.status === "conflict") {
                setConflict(res.conflict);
                setStatusMsg("");
                setErrorMsg(`检测到云端与本地版本冲突：本地与云端均有独立修改，已阻止静默覆盖，请选择下方处理方式。`);
                return;
            }
            setConflict(null);
            clearStoreConflict();
            if (res.status === "up-to-date") {
                setStatusMsg("本地与云端内容摘要完全一致，无需重复上传。");
            } else if (res.status === "pulled") {
                setStatusMsg(res.copyProjectId ? "已自动为本地旧稿另存备份副本，并拉取云端最新版本。" : "已无损拉取云端最新版本到本地。");
            } else if (res.status === "kept-both") {
                setStatusMsg("已保留双端版本：本地修改已另存为独立副本，当前画布已更新为云端最新版本。");
            } else {
                setStatusMsg(`已同步至云端${res.snapshotKey ? `，并生成历史快照（最多保留最近 ${prefs.maxSnapshots} 版）` : ""}。`);
            }
            setHistoryLoadedFor("");
            if (cloudLoaded) void refreshCloudList(prefs);
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "同步失败，请检查云存储连接设置。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }

    async function handlePullFromList(projectId: string, asNewCopy: boolean) {
        const opSignal = beginOp();
        setBusy(`pull:${projectId}`);
        setErrorMsg("");
        setStatusMsg(asNewCopy ? "正在将云端画布导入为新副本…" : "正在从云端拉取画布…");
        try {
            const res = await pullCloudProject({
                projectId,
                asNewCopy,
                prefs,
                signal: opSignal,
                onProgress: (stage) => {
                    if (!opSignal.aborted) setStatusMsg(stage);
                },
            });
            if (opSignal.aborted) return;
            setSelectedProjectId(res.projectId);
            setStatusMsg(
                asNewCopy
                    ? "已作为新画布导入到本地画布库。"
                    : res.backupProjectId
                        ? "检测到本地有未同步草稿，已自动为您另存本地保护副本并完成云端拉取。"
                        : "云端画布已拉取到本地。",
            );
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "拉取云端画布失败。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }

    async function handleRollback(snapshot: CloudHistorySnapshot) {
        const opSignal = beginOp();
        setBusy(`rollback:${snapshot.snapshotId}`);
        setErrorMsg("");
        setStatusMsg("正在准备安全回滚…");
        try {
            const res = await rollbackToCloudSnapshot({
                projectId: snapshot.projectId,
                snapshotKey: snapshot.key,
                createLocalBackup: true,
                prefs,
                signal: opSignal,
                onProgress: (stage) => {
                    if (!opSignal.aborted) setStatusMsg(stage);
                },
            });
            if (opSignal.aborted) return;
            setStatusMsg(
                `已安全回滚到 ${formatTime(snapshot.createdAt)} 的版本！` +
                    (res.localBackupProjectId ? "回滚前的本地状态已自动另存为保护副本，并在云端留存了回滚前快照。" : "回滚前状态已受保护。"),
            );
            void refreshHistoryList(snapshot.projectId, prefs);
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "历史版本回滚未完成。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }

    async function handleCloudShare(mode: "upload" | "download") {
        if (!selectedProjectId) {
            setErrorMsg("请先选择一张要分享的画布。");
            return;
        }
        const opSignal = beginOp();
        setBusy("share");
        setErrorMsg("");
        setShareHint("");
        setShareCopied(false);
        setStatusMsg("正在执行深度密钥脱敏并打包交互式只读 HTML…");
        try {
            if (mode === "download") {
                const snap = readProjectAsShareSnapshot(selectedProjectId);
                if (!snap) throw new Error("未找到要导出的画布。");
                const { blob, stepCount } = await generateSanitizedShareHtml({
                    graph: snap.graph,
                    title: snap.title,
                    shareOptions: shareOpt,
                    signal: opSignal,
                    onProgress: (stage) => {
                        if (!opSignal.aborted) setStatusMsg(stage);
                    },
                });
                if (opSignal.aborted) return;
                const safeName = (snap.title || "CGER画布").replace(/[\\/:*?"<>|]/g, "_");
                saveAs(blob, `${safeName}-脱敏只读画布.html`);
                setStatusMsg(`已生成脱敏离线交互式 HTML（共 ${stepCount} 个节点，已剔除一切密钥）。`);
                return;
            }

            const res = await uploadCloudShareHtml({
                projectId: selectedProjectId,
                shareOptions: shareOpt,
                prefs,
                signal: opSignal,
                onProgress: (stage) => {
                    if (!opSignal.aborted) setStatusMsg(stage);
                },
            });
            if (opSignal.aborted) return;
            setShareUrl(res.url);
            setShareHint(res.vendorHint ?? "");
            let copiedOk = false;
            try {
                await navigator.clipboard.writeText(res.url);
                copiedOk = true;
                setShareCopied(true);
            } catch {
                setShareCopied(false);
            }
            setStatusMsg(
                `云分享 HTML 已上传（${formatBytes(res.byteSize)} · ${res.stepCount} 个展示节点）${copiedOk ? "，分享链接已自动复制到剪贴板！" : "，请复制下方云端分享链接。"}`,
            );
        } catch (err) {
            if (!opSignal.aborted) {
                setErrorMsg(err instanceof Error ? err.message : "生成云分享链接失败，请检查对象存储设置。");
                setStatusMsg("");
            }
        } finally {
            setBusy(null);
        }
    }

    function applyS3VendorPreset(vendor: "cos" | "oss" | "r2" | "minio") {
        const current = prefs.s3;
        const region = current.region.trim();
        const bucket = current.bucket.trim();
        if (vendor === "oss") {
            const loc = (region || "cn-hangzhou").replace(/^oss-/, "");
            const endpoint = ossEndpoint(loc) || `https://oss-${loc}.aliyuncs.com`;
            setPrefs({
                ...prefs,
                useWorkspaceObjectStorage: false,
                s3: {
                    ...current,
                    provider: "oss",
                    region: loc,
                    endpoint,
                    publicBaseUrl: bucket ? `https://${bucket}.oss-${loc}.aliyuncs.com` : current.publicBaseUrl,
                    forcePathStyle: false,
                },
            });
        } else if (vendor === "cos") {
            const loc = region || "ap-guangzhou";
            const domain = `cos.${loc}.myqcloud.com`;
            setPrefs({
                ...prefs,
                useWorkspaceObjectStorage: false,
                s3: {
                    ...current,
                    provider: "s3",
                    region: loc,
                    endpoint: `https://${domain}`,
                    publicBaseUrl: bucket ? `https://${bucket}.${domain}` : current.publicBaseUrl,
                    forcePathStyle: false,
                },
            });
        } else if (vendor === "r2") {
            setPrefs({
                ...prefs,
                useWorkspaceObjectStorage: false,
                s3: {
                    ...current,
                    provider: "s3",
                    region: "auto",
                    endpoint: current.endpoint.includes("r2.cloudflarestorage.com")
                        ? current.endpoint
                        : "https://<你的AccountID>.r2.cloudflarestorage.com",
                    forcePathStyle: true,
                },
            });
        } else {
            setPrefs({
                ...prefs,
                useWorkspaceObjectStorage: false,
                s3: {
                    ...current,
                    provider: "s3",
                    region: region || "us-east-1",
                    endpoint: current.endpoint || "https://s3.example.com",
                    forcePathStyle: true,
                },
            });
        }
    }

    const shareS3 = useMemo(() => resolveShareS3Config(prefs), [prefs, wsObjectStorage]);
    const shareS3Ready = Boolean(shareS3.bucket.trim() && shareS3.accessKeyId.trim() && shareS3.secretAccessKey.trim());

    return (
        <div className="settings-network generation-workspace-controls space-y-4 text-sm" data-canvas-no-zoom>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--channel-line) px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                    <ShieldCheck className="size-4 shrink-0 text-emerald-500" aria-hidden />
                    <span className="truncate font-medium">{proxyBadge}</span>
                </div>
                <span className="text-xs text-muted-foreground">
                    当前引擎：{prefs.engine === "s3" ? "S3 对象存储 (SigV4)" : "WebDAV 网盘"}
                </span>
            </div>

            <div role="tablist" aria-label="云端能力页签" className="flex flex-wrap gap-1.5 border-b border-(--channel-line) pb-2.5">
                {(
                    [
                        ["sync", "云同步与备份", CloudUpload],
                        ["history", "历史版本回滚", History],
                        ["share", "一键云分享链接", Link2],
                        ["settings", "双引擎连接配置", Settings2],
                    ] as const
                ).map(([key, label, Icon]) => (
                    <Button
                        key={key}
                        type="button"
                        role="tab"
                        size="sm"
                        aria-selected={tab === key}
                        variant={tab === key ? "default" : "outline"}
                        onClick={() => {
                            setTab(key);
                            setErrorMsg("");
                        }}
                    >
                        <Icon className="size-3.5" aria-hidden />
                        {label}
                    </Button>
                ))}
            </div>

            {projects.length > 0 && tab !== "settings" && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--channel-line) px-3.5 py-2.5">
                    <label className="flex min-w-0 flex-1 items-center gap-2 text-xs font-medium">
                        <span className="shrink-0 text-muted-foreground">目标画布</span>
                        <select
                            aria-label="目标画布"
                            disabled={!!busy}
                            value={selectedProjectId}
                            onChange={(e) => {
                                setSelectedProjectId(e.target.value);
                                setShareUrl("");
                                setConflict(null);
                            }}
                            className="min-w-0 flex-1 truncate rounded-lg border border-(--channel-line) bg-transparent px-2.5 py-1.5 text-sm outline-none"
                        >
                            {projects.map((p) => (
                                <option key={p.id} value={p.id} className="bg-popover text-popover-foreground">
                                    {(p.title || "未命名画布") + (p.id === activeCanvasId ? "（当前画布）" : "") + ` · ${p.nodes.length} 节点`}
                                </option>
                            ))}
                        </select>
                    </label>
                    {currentProject && (
                        <span className="text-xs text-muted-foreground">
                            本地更新：{formatTime(currentProject.updatedAt)}
                        </span>
                    )}
                </div>
            )}

            {conflict && (
                <div role="alert" className="space-y-3 rounded-xl border border-amber-500/50 bg-amber-500/10 p-3.5">
                    <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden />
                        <div className="space-y-1">
                            <p className="m-0 font-semibold">
                                远端/本地冲突保护已触发：「{conflict.title}」未执行静默覆盖
                            </p>
                            <p className="m-0 text-xs leading-5 text-muted-foreground">
                                本地版本：{formatTime(conflict.localUpdatedAt)}（{conflict.localNodeCount} 个节点 · 摘要 #{conflict.localHash.slice(0, 8)}）
                                <br />
                                云端版本：{formatTime(conflict.remoteUpdatedAt)}（{conflict.remoteNodeCount} 个节点 · 摘要 #{conflict.remoteHash.slice(0, 8)}）
                                {conflict.newerSide === "remote"
                                    ? " —— 云端修改时间更新"
                                    : conflict.newerSide === "local"
                                        ? " —— 本地修改时间更新"
                                        : " —— 两端内容摘要不同"}
                            </p>
                        </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <Button
                            size="sm"
                            disabled={!!busy}
                            onClick={() => void handleSyncProject("keep-both", conflict.projectId)}
                        >
                            保留两者（本地另存副本 + 拉取云端）
                        </Button>
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={!!busy}
                            onClick={() => void handleSyncProject("force-local", conflict.projectId)}
                        >
                            以本地覆盖云端（先归档云端快照）
                        </Button>
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={!!busy}
                            onClick={() => void handleSyncProject("force-remote", conflict.projectId)}
                        >
                            以云端覆盖本地（先备份本地草稿）
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busy}
                            onClick={() => {
                                setConflict(null);
                                clearStoreConflict();
                            }}
                        >
                            稍后处理
                        </Button>
                    </div>
                </div>
            )}

            {errorMsg && (
                <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs leading-5 text-destructive">
                    {errorMsg}
                </div>
            )}
            {statusMsg && (
                <div role="status" className="flex items-center gap-2 rounded-xl border border-(--channel-line) px-3.5 py-2 text-xs leading-5">
                    {busy && <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />}
                    <span className="min-w-0 flex-1 break-words">{statusMsg}</span>
                    {busy && (
                        <button
                            type="button"
                            className="shrink-0 underline"
                            onClick={() => {
                                opController.current?.abort();
                                setBusy(null);
                                setStatusMsg("已取消操作。");
                            }}
                        >
                            取消
                        </button>
                    )}
                </div>
            )}

            {tab === "sync" && (
                <div className="space-y-4">
                    {!configured ? (
                        <div className="space-y-2 rounded-xl border border-dashed border-(--channel-line) p-4">
                            <p className="m-0 font-medium">尚未完成云存储连接配置</p>
                            <p className="m-0 text-xs leading-5 text-muted-foreground">
                                支持阿里云 OSS、腾讯云 COS、Cloudflare R2、AWS S3、MinIO 与 WebDAV（坚果云/Nextcloud/NAS）。所有访问密钥仅保存在本机安全配置中。
                            </p>
                            <Button size="sm" onClick={() => setTab("settings")}>
                                前往配置云存储连接
                            </Button>
                        </div>
                    ) : (
                        <>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button
                                    disabled={!!busy || !selectedProjectId}
                                    onClick={() => void handleSyncProject("check")}
                                >
                                    <CloudUpload className="size-4" aria-hidden />
                                    {busy === "sync" ? "正在同步…" : "立即同步目标画布"}
                                </Button>
                                <Button
                                    variant="outline"
                                    disabled={!!busy}
                                    onClick={() => void refreshCloudList()}
                                >
                                    <RefreshCw className={`size-4 ${busy === "list" ? "animate-spin" : ""}`} aria-hidden />
                                    刷新云端画布列表
                                </Button>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={!!busy}
                                    onClick={() => setTab("history")}
                                >
                                    <History className="size-4" aria-hidden />
                                    查看历史快照
                                </Button>
                            </div>

                            <div className="space-y-3 rounded-xl border border-(--channel-line) p-3.5">
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div>
                                        <p className="m-0 font-medium">防抖自动云备份与历史保留策略</p>
                                        <p className="m-0 text-xs text-muted-foreground">
                                            画布保存后自动防抖备份到云端；遇到远端被其他设备更新时自动暂停并提示冲突，绝不静默覆盖。
                                        </p>
                                    </div>
                                    <label className="flex items-center gap-2 text-xs font-medium">
                                        <SettingsNetworkSwitch
                                            id="cloud-auto-backup"
                                            checked={prefs.autoBackupEnabled}
                                            onCheckedChange={(checked) => void persistPrefs({ ...prefs, autoBackupEnabled: checked })}
                                        />
                                        开启自动云备份
                                    </label>
                                </div>
                                <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
                                    <label className="flex items-center gap-2">
                                        <span className="text-muted-foreground">防抖间隔</span>
                                        <select
                                            value={String(prefs.autoBackupDebounceSec)}
                                            onChange={(e) => void persistPrefs({ ...prefs, autoBackupDebounceSec: Number(e.target.value) })}
                                            className="rounded-md border border-(--channel-line) bg-transparent px-2 py-1"
                                        >
                                            <option value="15" className="bg-popover text-popover-foreground">15 秒</option>
                                            <option value="30" className="bg-popover text-popover-foreground">30 秒</option>
                                            <option value="60" className="bg-popover text-popover-foreground">60 秒</option>
                                            <option value="180" className="bg-popover text-popover-foreground">3 分钟</option>
                                        </select>
                                    </label>
                                    <label className="flex items-center gap-2">
                                        <SettingsNetworkSwitch
                                            id="cloud-keep-history"
                                            checked={prefs.keepHistory}
                                            onCheckedChange={(checked) => void persistPrefs({ ...prefs, keepHistory: checked })}
                                        />
                                        保留云端历史版本快照
                                    </label>
                                    {prefs.keepHistory && (
                                        <label className="flex items-center gap-2">
                                            <span className="text-muted-foreground">最多保留最近</span>
                                            <select
                                                value={String(prefs.maxSnapshots)}
                                                onChange={(e) => void persistPrefs({ ...prefs, maxSnapshots: Number(e.target.value) })}
                                                className="rounded-md border border-(--channel-line) bg-transparent px-2 py-1"
                                            >
                                                {[5, 10, 15, 20, 30, 50].map((n) => (
                                                    <option key={n} value={n} className="bg-popover text-popover-foreground">
                                                        {n} 个版本
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                </div>
                            </div>

                            <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                    <h4 className="m-0 text-sm font-semibold">云端画布列表</h4>
                                    {!cloudLoaded && (
                                        <button type="button" className="text-xs underline" onClick={() => void refreshCloudList()}>
                                            点击读取云端列表
                                        </button>
                                    )}
                                </div>
                                {cloudProjects.length > 0 ? (
                                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                                        {cloudProjects.map((item) => {
                                            const localExists = projects.some((p) => p.id === item.projectId);
                                            return (
                                                <div
                                                    key={item.projectId}
                                                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--channel-line) px-3.5 py-2.5"
                                                >
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex items-center gap-2">
                                                            <span className="truncate font-medium">{item.title || "未命名画布"}</span>
                                                            {localExists && (
                                                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                                                                    本机已有
                                                                </span>
                                                            )}
                                                        </div>
                                                        <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                                                            {item.nodeCount} 节点 · {item.connectionCount} 连线 · {formatBytes(item.byteSize)} · 云端同步于 {formatTime(item.syncedAt || item.updatedAt)}
                                                        </p>
                                                    </div>
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                        <Button
                                                            size="xs"
                                                            variant="outline"
                                                            disabled={!!busy}
                                                            onClick={() => void handlePullFromList(item.projectId, false)}
                                                        >
                                                            <Download className="size-3.5" aria-hidden />
                                                            {localExists ? "拉取更新" : "拉取到本地"}
                                                        </Button>
                                                        <Button
                                                            size="xs"
                                                            variant="ghost"
                                                            disabled={!!busy}
                                                            onClick={() => void handlePullFromList(item.projectId, true)}
                                                        >
                                                            另存新画布
                                                        </Button>
                                                        <Button
                                                            size="xs"
                                                            variant="ghost"
                                                            disabled={!!busy}
                                                            onClick={() => {
                                                                setSelectedProjectId(item.projectId);
                                                                setTab("history");
                                                                void refreshHistoryList(item.projectId);
                                                            }}
                                                        >
                                                            历史版本
                                                        </Button>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : cloudLoaded ? (
                                    <p className="m-0 rounded-xl border border-dashed border-(--channel-line) px-4 py-6 text-center text-xs text-muted-foreground">
                                        当前云端目录还没有同步过的画布。
                                    </p>
                                ) : null}
                            </div>
                        </>
                    )}
                </div>
            )}

            {tab === "history" && (
                <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="m-0 text-xs leading-5 text-muted-foreground">
                            安全回滚承诺：执行回滚前，系统会自动将您当前的本地草稿另存为保护副本并上传一条「回滚前保护快照」，100% 防止误回滚丢稿。
                        </p>
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={!!busy || !configured || !selectedProjectId}
                            onClick={() => void refreshHistoryList(selectedProjectId)}
                        >
                            <RefreshCw className={`size-3.5 ${busy === "history" ? "animate-spin" : ""}`} aria-hidden />
                            刷新历史快照
                        </Button>
                    </div>
                    {!configured ? (
                        <Button size="sm" onClick={() => setTab("settings")}>
                            先配置云存储连接
                        </Button>
                    ) : snapshots.length > 0 ? (
                        <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                            {snapshots.map((snap) => (
                                <div
                                    key={snap.key}
                                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--channel-line) px-3.5 py-2.5"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-medium">{formatTime(snap.createdAt)}</span>
                                            <span className="rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                                                {reasonLabels[snap.reason] ?? "历史快照"}
                                            </span>
                                            {snap.contentHash && (
                                                <span className="font-mono text-[11px] text-muted-foreground">
                                                    #{snap.contentHash.slice(0, 8)}
                                                </span>
                                            )}
                                        </div>
                                        <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                                            {snap.nodeCount} 个节点 · {snap.connectionCount} 条连线 · 大小 {formatBytes(snap.byteSize)}
                                        </p>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={!!busy}
                                        onClick={() => void handleRollback(snap)}
                                    >
                                        <RotateCcw className="size-3.5" aria-hidden />
                                        安全回滚到此版
                                    </Button>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <p className="m-0 rounded-xl border border-dashed border-(--channel-line) px-4 py-8 text-center text-xs text-muted-foreground">
                            暂无云端历史快照记录，请先在「云同步与备份」中同步一次当前画布。
                        </p>
                    )}
                </div>
            )}

            {tab === "share" && (
                <div className="space-y-4">
                    <div className="rounded-xl border border-(--channel-line) p-3.5">
                        <div className="flex items-center gap-2 font-medium">
                            <LockKeyhole className="size-4 text-emerald-500" aria-hidden />
                            一键上传脱敏只读交互式 HTML 云分享
                        </div>
                        <p className="m-0 mt-1 text-xs leading-5 text-muted-foreground">
                            将当前画布打包为独立只读、支持自由缩放与步骤导览的 HTML 快照，自动深度剔除一切模型 API Key、云存储 AK/SK、WebDAV 密码与本机隐私路径，直传至您的 S3 / R2 / OSS / COS 桶并产出可分享 URL。
                        </p>
                    </div>

                    <fieldset disabled={!!busy} className="flex flex-wrap gap-x-6 gap-y-2 rounded-xl border border-(--channel-line) px-3.5 py-3">
                        {(
                            [
                                ["text", "包含文本节点正文"],
                                ["prompt", "公开生成提示词"],
                                ["params", "公开模型与生成参数"],
                            ] as const
                        ).map(([k, label]) => (
                            <label key={k} className="flex cursor-pointer items-center gap-2 text-xs">
                                <input
                                    type="checkbox"
                                    className="size-4"
                                    checked={shareOpt[k]}
                                    onChange={(e) => {
                                        setShareOpt({ ...shareOpt, [k]: e.target.checked });
                                        setShareUrl("");
                                    }}
                                />
                                {label}
                            </label>
                        ))}
                    </fieldset>

                    <div className="flex flex-wrap items-center gap-2">
                        {shareS3Ready ? (
                            <Button
                                disabled={!!busy || !selectedProjectId}
                                onClick={() => void handleCloudShare("upload")}
                            >
                                <Link2 className="size-4" aria-hidden />
                                {busy === "share" ? "正在打包并上传…" : "一键上传并复制云分享 URL"}
                            </Button>
                        ) : (
                            <Button
                                onClick={() => setTab("settings")}
                            >
                                <Settings2 className="size-4" aria-hidden />
                                先配置 S3/OSS/COS/R2 存储桶
                            </Button>
                        )}
                        <Button
                            variant="outline"
                            disabled={!!busy || !selectedProjectId}
                            onClick={() => void handleCloudShare("download")}
                        >
                            <Download className="size-4" aria-hidden />
                            下载脱敏离线 HTML
                        </Button>
                    </div>

                    {shareUrl && (
                        <div className="space-y-2 rounded-xl border border-emerald-500/40 bg-emerald-500/5 p-3.5">
                            <div className="flex items-center gap-2">
                                <input
                                    aria-label="云端分享链接"
                                    readOnly
                                    value={shareUrl}
                                    onFocus={(e) => e.currentTarget.select()}
                                    className="min-w-0 flex-1 rounded-lg border border-(--channel-line) bg-transparent px-2.5 py-1.5 text-xs"
                                />
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={async () => {
                                        try {
                                            await navigator.clipboard.writeText(shareUrl);
                                            setShareCopied(true);
                                        } catch {
                                            setShareCopied(false);
                                        }
                                    }}
                                >
                                    {shareCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                                    {shareCopied ? "已复制" : "复制链接"}
                                </Button>
                                <Button asChild size="sm" variant="ghost">
                                    <a href={shareUrl} target="_blank" rel="noopener noreferrer">
                                        打开<ExternalLink className="size-3.5" />
                                    </a>
                                </Button>
                            </div>
                            {shareHint && <p className="m-0 text-xs leading-5 text-muted-foreground">{shareHint}</p>}
                        </div>
                    )}
                </div>
            )}

            {tab === "settings" && (
                <div className="space-y-4">
                    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="存储引擎选择">
                        <Button
                            size="sm"
                            variant={prefs.engine === "s3" ? "default" : "outline"}
                            aria-pressed={prefs.engine === "s3"}
                            onClick={() => setPrefs({ ...prefs, engine: "s3" })}
                        >
                            S3 兼容对象存储（OSS / COS / R2 / AWS S3 / MinIO）
                        </Button>
                        <Button
                            size="sm"
                            variant={prefs.engine === "webdav" ? "default" : "outline"}
                            aria-pressed={prefs.engine === "webdav"}
                            onClick={() => setPrefs({ ...prefs, engine: "webdav" })}
                        >
                            WebDAV（坚果云 / Nextcloud / 群晖 NAS）
                        </Button>
                    </div>

                    {prefs.engine === "s3" ? (
                        <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--channel-line) px-3.5 py-2.5">
                                <label className="flex items-center gap-2.5 text-xs font-medium">
                                    <SettingsNetworkSwitch
                                        id="cloud-reuse-workspace-s3"
                                        checked={prefs.useWorkspaceObjectStorage}
                                        onCheckedChange={(checked) => setPrefs({ ...prefs, useWorkspaceObjectStorage: checked })}
                                    />
                                    直接复用「设置 → 对象存储」已配置的存储桶与密钥
                                </label>
                                <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:object-storage")}
                                >
                                    打开对象存储设置
                                </Button>
                            </div>

                            <div>
                                <label htmlFor="cloud-sync-prefix" className="mb-1 block text-xs font-medium">
                                    云同步专属目录前缀（与普通素材分目录隔离）
                                </label>
                                <Input
                                    id="cloud-sync-prefix"
                                    value={prefs.syncPrefix}
                                    placeholder="例如 cger-cloud-sync"
                                    onChange={(e) =>
                                        setPrefs({
                                            ...prefs,
                                            syncPrefix: e.target.value,
                                            s3: { ...prefs.s3, prefix: e.target.value },
                                        })
                                    }
                                    className="settings-network-field"
                                />
                            </div>

                            {prefs.useWorkspaceObjectStorage ? (
                                <div className="rounded-xl border border-(--channel-line) px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
                                    {wsObjectStorage.bucket ? (
                                        <>
                                            当前复用存储桶：<strong className="text-foreground">{wsObjectStorage.bucket}</strong>
                                            （区域：{wsObjectStorage.region || "auto"} · 寻址：{wsObjectStorage.forcePathStyle ? "Path-style 路径式" : "Virtual-hosted 虚拟主机式"}）
                                        </>
                                    ) : (
                                        "「设置 → 对象存储」尚未填写存储桶。您可以去「对象存储」统一填写，或关闭上方开关在此单独配置云同步桶。"
                                    )}
                                </div>
                            ) : (
                                <div className="space-y-3 rounded-xl border border-(--channel-line) p-3.5">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="text-xs text-muted-foreground">快捷预设：</span>
                                        <Button type="button" size="xs" variant="outline" onClick={() => applyS3VendorPreset("cos")}>
                                            腾讯云 COS
                                        </Button>
                                        <Button type="button" size="xs" variant="outline" onClick={() => applyS3VendorPreset("oss")}>
                                            阿里云 OSS
                                        </Button>
                                        <Button type="button" size="xs" variant="outline" onClick={() => applyS3VendorPreset("r2")}>
                                            Cloudflare R2
                                        </Button>
                                        <Button type="button" size="xs" variant="outline" onClick={() => applyS3VendorPreset("minio")}>
                                            AWS S3 / MinIO
                                        </Button>
                                    </div>
                                    <div className="storage-pair">
                                        <div>
                                            <label htmlFor="cloud-s3-endpoint" className="mb-1 block text-xs">Endpoint 服务地址</label>
                                            <Input
                                                id="cloud-s3-endpoint"
                                                placeholder="https://cos.ap-guangzhou.myqcloud.com"
                                                value={prefs.s3.endpoint}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, endpoint: e.target.value } })}
                                                className="settings-network-field"
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="cloud-s3-region" className="mb-1 block text-xs">区域 Region</label>
                                            <Input
                                                id="cloud-s3-region"
                                                placeholder="ap-guangzhou / cn-hangzhou / auto"
                                                value={prefs.s3.region}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, region: e.target.value } })}
                                                className="settings-network-field"
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="cloud-s3-bucket" className="mb-1 block text-xs">存储桶 Bucket</label>
                                            <Input
                                                id="cloud-s3-bucket"
                                                placeholder="my-canvas-bucket"
                                                value={prefs.s3.bucket}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, bucket: e.target.value } })}
                                                className="settings-network-field"
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="cloud-s3-public" className="mb-1 block text-xs">公开访问域名（云分享用，选填）</label>
                                            <Input
                                                id="cloud-s3-public"
                                                placeholder="https://share.example.com"
                                                value={prefs.s3.publicBaseUrl ?? ""}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, publicBaseUrl: e.target.value } })}
                                                className="settings-network-field"
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="cloud-s3-ak" className="mb-1 block text-xs">AccessKey ID / SecretId</label>
                                            <SettingsPasswordInput
                                                id="cloud-s3-ak"
                                                label="AccessKey ID"
                                                autoComplete="new-password"
                                                placeholder="输入访问密钥 ID"
                                                value={prefs.s3.accessKeyId}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, accessKeyId: e.target.value } })}
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="cloud-s3-sk" className="mb-1 block text-xs">SecretAccessKey / SecretKey</label>
                                            <SettingsPasswordInput
                                                id="cloud-s3-sk"
                                                label="SecretAccessKey"
                                                autoComplete="new-password"
                                                placeholder="输入秘密访问密钥（仅存本机）"
                                                value={prefs.s3.secretAccessKey}
                                                onChange={(e) => setPrefs({ ...prefs, s3: { ...prefs.s3, secretAccessKey: e.target.value } })}
                                            />
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-6 pt-1 text-xs">
                                        <label className="flex items-center gap-2">
                                            <SettingsNetworkSwitch
                                                id="cloud-s3-path-style"
                                                checked={prefs.s3.forcePathStyle}
                                                onCheckedChange={(checked) => setPrefs({ ...prefs, s3: { ...prefs.s3, forcePathStyle: checked } })}
                                            />
                                            Path-style 路径式寻址（R2 / MinIO 建议开启；OSS / COS 建议关闭用 Virtual-hosted）
                                        </label>
                                        <label className="flex items-center gap-2">
                                            <SettingsNetworkSwitch
                                                id="cloud-s3-signed-read"
                                                checked={Boolean(prefs.s3.signedRead)}
                                                onCheckedChange={(checked) => setPrefs({ ...prefs, s3: { ...prefs.s3, signedRead: checked } })}
                                            />
                                            云分享使用私有桶临时签名链接
                                        </label>
                                    </div>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="space-y-3 rounded-xl border border-(--channel-line) p-3.5">
                            <div className="storage-pair">
                                <div>
                                    <label htmlFor="cloud-dav-url" className="mb-1 block text-xs">WebDAV 服务地址</label>
                                    <Input
                                        id="cloud-dav-url"
                                        placeholder="例如 https://dav.jianguoyun.com/dav/"
                                        value={prefs.webdav.url}
                                        onChange={(e) => setPrefs({ ...prefs, webdav: { ...prefs.webdav, url: e.target.value } })}
                                        className="settings-network-field"
                                    />
                                </div>
                                <div>
                                    <label htmlFor="cloud-dav-dir" className="mb-1 block text-xs">远程多级目录（自动递归创建）</label>
                                    <Input
                                        id="cloud-dav-dir"
                                        placeholder="例如 我的坚果云/cger-canvas"
                                        value={prefs.webdav.directory}
                                        onChange={(e) => setPrefs({ ...prefs, webdav: { ...prefs.webdav, directory: e.target.value } })}
                                        className="settings-network-field"
                                    />
                                </div>
                                <div>
                                    <label htmlFor="cloud-dav-user" className="mb-1 block text-xs">用户名</label>
                                    <Input
                                        id="cloud-dav-user"
                                        placeholder="WebDAV 账号邮箱或用户名"
                                        value={prefs.webdav.username}
                                        onChange={(e) => setPrefs({ ...prefs, webdav: { ...prefs.webdav, username: e.target.value } })}
                                        className="settings-network-field"
                                    />
                                </div>
                                <div>
                                    <label htmlFor="cloud-dav-pass" className="mb-1 block text-xs">应用专用密码</label>
                                    <SettingsPasswordInput
                                        id="cloud-dav-pass"
                                        label="WebDAV 密码"
                                        autoComplete="new-password"
                                        placeholder="输入应用密码（仅保存在本机）"
                                        value={prefs.webdav.password}
                                        onChange={(e) => setPrefs({ ...prefs, webdav: { ...prefs.webdav, password: e.target.value } })}
                                    />
                                </div>
                            </div>
                        </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                        <Button
                            variant="outline"
                            disabled={!!busy}
                            onClick={() => void persistPrefs(prefs)}
                        >
                            保存连接配置
                        </Button>
                        <Button
                            disabled={!!busy || !configured}
                            onClick={() => void handleTestConnection()}
                        >
                            {busy === "test" ? "正在测试连接…" : "一键测试连接"}
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}

export function CloudSyncModal() {
    const open = useCloudSyncStore((s) => s.dialogOpen);
    const activeTab = useCloudSyncStore((s) => s.activeTab);
    const closeDialog = useCloudSyncStore((s) => s.closeDialog);
    return (
        <Dialog.Root open={open} onOpenChange={(next) => { if (!next) closeDialog(); }}>
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[1050] flex items-center justify-center overflow-y-auto bg-black/50 px-3 py-6">
                    <Dialog.Content
                        aria-describedby={undefined}
                        data-canvas-no-zoom
                        onKeyDown={(e) => e.stopPropagation()}
                        onKeyUp={(e) => e.stopPropagation()}
                        onWheel={(e) => e.stopPropagation()}
                        className={`${styles.settings} ${styles.channels} workbench-dialog relative flex max-h-[88dvh] w-full max-w-[780px] flex-col overflow-hidden rounded-2xl bg-(--workbench-elevated-panel) text-(--workbench-elevated-text) shadow-2xl outline-none`}
                    >
                        <header className="flex shrink-0 items-center justify-between border-b border-(--channel-line) px-6 py-4">
                            <Dialog.Title className="m-0 flex items-center gap-2 text-base font-semibold">
                                <Cloud className="size-4.5" aria-hidden />
                                云端同步、历史版本回滚与云分享
                            </Dialog.Title>
                            <Dialog.Close
                                aria-label="关闭云同步窗口"
                                className="grid size-8 cursor-pointer place-items-center rounded text-(--channel-tertiary) hover:bg-muted hover:text-foreground"
                            >
                                <X className="size-4" aria-hidden />
                            </Dialog.Close>
                        </header>
                        <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:p-6">
                            {open && <ConfigCloudSync initialTab={activeTab} />}
                        </div>
                    </Dialog.Content>
                </Dialog.Overlay>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
