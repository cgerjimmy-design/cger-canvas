import { useMacBucket } from "@workbench/services/mac-cos";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { CanvasBalance } from "@workbench/components/layout/cger-balance";
import { Cable, KeyRound, Cloud, FileText, Image, Clapperboard, Download, FileUp, LoaderCircle, Plus } from "lucide-react";
import { toast } from "sonner";

import { ArchivePublishError, importProjectArchive } from "@workbench/lib/canvas/work-archive";
import { CanvasDeleteProjectsDialog } from "@workbench/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard } from "@workbench/components/canvas/canvas-project-card";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import "./canvas-library.css";

export default function CanvasPage() {
    const exportProjects = useProjectExport();

    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { scope, createProject, creating } = useCanvasProjectActions(`canvas-library:${searchParams.toString()}`);
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef<ScopeBinding | null>(null);
    const [failedAutoScope, setFailedAutoScope] = useState<ScopeBinding | null>(null);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasStore((state) => state.projects);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const agentQuery = agentMode ? `?${searchParams.toString()}` : "";
    const createAndEnter = useCallback(async () => {
        if (!scope || scope.signal.aborted) return;
        const query = agentQuery;
        const id = await createProject(`无限画布 ${useCanvasStore.getState().projects.length + 1}`);
        if (id && !scope.signal.aborted) navigate(`/canvas/${id}${query}`);
    }, [agentQuery, createProject, navigate, scope]);
    const importCanvas = async (file?: File) => {
        if (!file || !scope || scope.signal.aborted) return;
        try {
            const ids = await importProjectArchive(file, scope.signal);
            if (!scope.signal.aborted) toast.success(`已导入 ${ids.length} 个画布`, workbenchMessageOptions.success);
        } catch (error) {
            if (!scope.signal.aborted) toast.error(error instanceof ArchivePublishError ? error.message : "导入失败，请选择包含完整文件的画布作品包。", workbenchMessageOptions.error);
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || !scope || autoOpenRef.current === scope || (mode !== "new" && mode !== "recent")) return;
        autoOpenRef.current = scope;
        const recent = mode === "recent" ? projects[0]?.id : undefined;
        const query = agentQuery;
        void Promise.resolve().then(async () => {
            if (scope.signal.aborted) return;
            const id = recent ?? await createProject(`无限画布 ${useCanvasStore.getState().projects.length + 1}`);
            if (scope.signal.aborted) return;
            if (id) navigate(`/canvas/${id}${query}`);
            else setFailedAutoScope(scope);
        });
    }, [agentQuery, createProject, hydrated, mode, navigate, projects, scope]);

    if (hydrated && (mode === "new" || mode === "recent") && (!scope || failedAutoScope !== scope)) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <main className="canvas-library generation-workspace-controls h-full overflow-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
                <header className="flex flex-wrap items-end justify-between gap-4 border-b border-stone-200 pb-6 dark:border-stone-800">
                    <div>
                        <p className="text-[11px] font-bold tracking-[.2em] text-orange-800 dark:text-orange-300">CGER CANVAS</p>
                        <h1 className="mt-3 text-3xl font-semibold">我的画布</h1>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {location.protocol === "file:" && <>
                            <CanvasBalance />
                            <Button variant="outline" onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:external-agent")}><Cable className="size-4" />MCP</Button>
                            <Button variant="outline" onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:channels")}><KeyRound className="size-4" />API Key</Button>
                        </>}
                        <Button variant="outline" onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:object-storage")}><Cloud className="size-4" />对象存储</Button>
                        <Button variant="outline" onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:cloud-sync")}>云同步</Button>
                        {selectedIds.length ? (
                            <>
                                <Button variant="outline" disabled={!hydrated} onClick={() => void exportProjects(projects.filter((project) => selectedIds.includes(project.id)), `无限画布-${selectedIds.length}`)}>
                                    <Download className="size-4" />导出选中
                                </Button>
                                <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(selectedIds)}>
                                    删除选中
                                </Button>
                            </>
                        ) : null}
                        {projects.length ? (
                            <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(projects.map((project) => project.id))}>
                                删除全部
                            </Button>
                        ) : null}
                        <Button variant="outline" disabled={!hydrated} onClick={() => inputRef.current?.click()}>
                            <FileUp className="size-4" />导入画布
                        </Button>
                        <Button disabled={!hydrated || creating} aria-busy={creating} onClick={createAndEnter}>
                            {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                        </Button>
                    </div>
                </header>

                {!hydrated ? (
                    <section className="flex min-h-[360px] items-center justify-center border-y border-stone-200 text-sm text-stone-500 dark:border-stone-800">正在加载画布...</section>
                ) : projects.length ? (
                    <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
                        {projects.map((project) => (
                            <CanvasProjectCard key={project.id} project={project} />
                        ))}
                    </div>
                ) : location.protocol === "file:" ? (
                    <section className="cger-start flex min-h-[440px] flex-col items-center justify-center rounded-2xl border border-stone-200 px-5 text-center dark:border-stone-800"
                        style={{ backgroundImage: "radial-gradient(circle, rgba(135,135,135,.14) 1px, transparent 1px)", backgroundSize: "18px 18px" }}>
                        <div className="cger-flow mb-8 flex items-center">
                            {[{ Icon: FileText, name: "文字" }, { Icon: Image, name: "分镜图" }, { Icon: Clapperboard, name: "视频" }].map(({ Icon, name }, i) =>
                                <div key={name} className="flex items-center">
                                    {i > 0 && <div className="h-px w-10 bg-orange-500/60 sm:w-16" />}
                                    <div className="flex h-20 w-20 flex-col items-center justify-center gap-2 rounded-xl border border-orange-500/30 bg-background text-xs shadow-sm">
                                        <Icon className="size-6 text-orange-700 dark:text-orange-300" />{name}
                                    </div>
                                </div>)}
                        </div>
                        <h2 className="text-xl font-semibold">从第一个镜头开始</h2>
                        <p className="mt-3 text-sm text-muted-foreground">填入 CGER Key，新建画布，点击底部「分镜」添加三个相连的节点。</p>
                        <p className="mt-1.5 text-sm text-muted-foreground">{useMacBucket() ? "已连接本机存储桶，参考素材使用公开链接。请勿上传保密素材。" : "使用本地参考素材时，请先设置自己的对象存储。"}</p>
                        <Button disabled={creating} className="mt-6" onClick={createAndEnter}><Plus className="size-4" />新建画布</Button>
                    </section>
                ) : (
                    <section className="flex min-h-[360px] flex-col items-center justify-center border-y border-stone-200 text-center dark:border-stone-800">
                        <h2 className="text-xl font-medium">还没有画布</h2>
                        <p className="mt-3 text-sm text-stone-500">新建一个画布后，就可以独立保存节点、连线和画布外观。</p>
                        <Button disabled={creating} aria-busy={creating} className="mt-6" onClick={createAndEnter}>
                            {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                        </Button>
                    </section>
                )}
                {location.protocol === "file:" && (
                    <p className="text-center text-xs text-muted-foreground">
                        {useMacBucket()
                            ? "画布和密钥保存在本机。请定期导出画布备份，勿分享含密钥的配置备份。"
                            : "画布和密钥保存在此浏览器中。请定期导出画布备份。分发时只发送原版 HTML，勿分享含密钥的配置备份。"}
                        {typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent)
                            ? " Windows 用户绑定项目文件夹时建议选择 D 盘等非系统盘，避免视频占满 C 盘。"
                            : ""}
                    </p>
                )}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog />
        </main>
    );
}
