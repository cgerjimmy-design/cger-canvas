import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Eye, Link2, LockKeyhole } from "lucide-react";
import { saveAs } from "file-saver";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useWorkspaceConfigStore } from "@workbench/stores/use-workspace-config-store";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { planShare, offlinePage, shareLink, shareEvent, viewer, type Options } from "@workbench/lib/canvas/share";
import { useMacBucket, macBucketHost } from "@workbench/services/mac-cos";
import { CanvasDialog } from "./canvas-dialog";

export function CanvasShare({ session, title }: { session: CanvasSession; title: string }) {
    const [snapshot, show] = useState<{ graph: CanvasSessionSnapshot; title: string }>();
    useEffect(() => {
        const open = (event: Event) => {
            if (!session.signal.aborted && (event as CustomEvent).detail === session.projectId)
                show({ graph: session.getSnapshot(), title });
        };
        window.addEventListener(shareEvent, open);
        return () => window.removeEventListener(shareEvent, open);
    }, [session, title]);
    return snapshot && <ShareDialog {...snapshot} key={session.projectId} close={() => show(undefined)} />;
}

function ShareDialog({ graph, title, close }: { graph: CanvasSessionSnapshot; title: string; close: () => void }) {
    const hasSelection = graph.selection.nodeIds.length > 0;
    const [opt, change] = useState<Options>({ scope: "all", text: true, prompt: false, params: false });
    const [progress, status] = useState(""),
        [error, issue] = useState(""),
        [link, result] = useState(""),
        [copied, confirm] = useState(false);
    const [preview, inspect] = useState("");
    const active = useRef<AbortController | null>(null);
    useEffect(() => () => active.current?.abort(), []);
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const plan = useMemo(() => planShare(graph, title, opt), [graph, title, opt]);
    const cfg = useWorkspaceConfigStore((s) => s.objectStorage);
    const native = useMacBucket();
    const configured = native || Boolean(cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
    const disabled = !!progress || !plan.page.steps.length;
    function reset(patch: Partial<Options>) {
        if (active.current) return;
        change({ ...opt, ...patch });
        result("");
        confirm(false);
        issue("");
    }
    async function copy(url: string) {
        try {
            await navigator.clipboard.writeText(url);
            confirm(true);
        } catch {
            confirm(false);
        }
    }
    async function start(action: "preview" | "file" | "link") {
        if (active.current || disabled) return;
        const run = new AbortController();
        active.current = run;
        const tick = (s: string) => {
            if (!run.signal.aborted) status(s);
        };
        issue("");
        tick("正在准备…");
        try {
            if (action === "link") {
                const url = await shareLink(plan, run.signal, tick);
                run.signal.throwIfAborted();
                result(url);
                await copy(url);
            } else {
                const html = await offlinePage(plan, run.signal, tick);
                run.signal.throwIfAborted();
                if (action === "file") saveAs(html, (plan.page.title || "CGER").replace(/[\\/:*?"<>|]/g, "_") + "-制作过程.html");
                else {
                    const content = await html.text();
                    run.signal.throwIfAborted();
                    inspect(content);
                }
            }
        } catch (e) {
            if (!run.signal.aborted)
                issue(e instanceof Error && !/https?:|file:|blob:/.test(e.message) ? e.message : "生成分享失败，请检查素材或存储配置。");
        } finally {
            if (active.current === run) {
                active.current = null;
                status("");
            }
        }
    }
    const count = plan.page.steps.length;
    const promptCount = plan.page.items.filter((item) => item.prompt).length;

    return (
        <CanvasDialog
            title={preview ? "客户视角 · 只读预览" : "分享画布"}
            open
            onClose={() => (preview ? inspect("") : close())}
            width={preview ? 1100 : 536}
        >
            {preview ? (
                <div className="space-y-3">
                    <iframe
                        title="画布分享预览"
                        className="h-[70dvh] w-full rounded-xl border"
                        sandbox="allow-scripts"
                        referrerPolicy="no-referrer"
                        srcDoc={preview}
                    />
                    <Button type="button" variant="outline" onClick={() => inspect("")}>
                        返回分享设置
                    </Button>
                </div>
            ) : (
                <div className="space-y-4 pt-1 text-sm" onWheel={(e) => e.stopPropagation()}>
                    <div className="rounded-xl border p-3" style={{ borderColor: theme.toolbar.border }}>
                        <div className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate font-medium">{plan.page.title || "未命名画布"}</span>
                            <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                <LockKeyhole className="size-3" />
                                只读快照
                            </span>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                            {count} 个步骤 · {plan.page.edges.length} 条连线 · {plan.sources.length} 份素材
                            {opt.prompt ? " · " + promptCount + " 条提示词" : ""}
                        </p>
                    </div>
                    <fieldset disabled={!!progress} className="space-y-3">
                        <label className="flex items-center justify-between gap-3">
                            分享范围
                            <select
                                aria-label="分享范围"
                                value={opt.scope}
                                onChange={(e) => reset({ scope: e.target.value as Options["scope"] })}
                                className="rounded-lg border bg-popover px-3 py-1.5 text-popover-foreground"
                            >
                                <option value="all">整张画布</option>
                                <option value="chain" disabled={!hasSelection}>
                                    选中节点和上游素材
                                </option>
                                <option value="selection" disabled={!hasSelection}>
                                    仅选中节点
                                </option>
                            </select>
                        </label>
                        <div className="flex flex-wrap gap-x-5 gap-y-2">
                            {(
                                [
                                    ["text", "包含文本正文"],
                                    ["prompt", "公开提示词"],
                                    ["params", "公开生成参数"],
                                ] as const
                            ).map(([k, name]) => (
                                <label key={k} className="flex cursor-pointer items-center gap-1.5">
                                    <input
                                        className="size-4"
                                        type="checkbox"
                                        checked={opt[k]}
                                        onChange={(e) => reset({ [k]: e.target.checked })}
                                    />
                                    {name}
                                </label>
                            ))}
                        </div>
                    </fieldset>
                    <p className="text-xs leading-5 text-muted-foreground">
                        按当前连线展示制作步骤，仅分享当前结果和参考素材。标题、勾选的正文与素材本身可能包含创作信息，请先预览。聊天、记忆库和账号配置不随画布分享。
                    </p>
                    {!!opt.prompt && (
                        <p className="text-xs text-amber-600 dark:text-amber-400">
                            包含已保存的提示词或当前草稿。已写入提示词的记忆也会公开。
                        </p>
                    )}
                    {plan.page.cycle && (
                        <p className="text-xs" role="status">
                            部分连线存在循环，这些步骤按画布顺序列出。
                        </p>
                    )}
                    <div className="border-t pt-3 text-xs leading-5 text-muted-foreground">
                        {configured ? (
                            <p className="break-all">
                                加密副本将写入「{native ? macBucketHost : cfg.bucket}」的 canvas-shares 目录。完整链接可转发。
                                {!native && cfg.signedRead
                                    ? "签名最长有效 " + cfg.expiresSeconds + " 秒，凭据到期时可能提前失效。"
                                    : "删除桶内这份副本可停止后续访问。"}
                            </p>
                        ) : (
                            <p>在线分享需要自己的对象存储桶。保存离线文件无需配置，发送给客户后用浏览器打开即可。</p>
                        )}
                        <details className="mt-2">
                            <summary className="cursor-pointer">链接与存储设置</summary>
                            <p className="mt-1 break-all">
                                桶需允许画布上传及读取，并允许 {new URL(viewer).origin} 跨域
                                GET。{!native && "腾讯云 COS 和阿里云 OSS 可在对象存储中点「一键配置跨域」。"}过期或取消上传不会自动清理桶内文件。
                            </p>
                            <button
                                className="mt-1 underline"
                                disabled={!!progress}
                                onClick={() => {
                                    close();
                                    useConfigStore.getState().openConfigDialog(false, "builtin:object-storage");
                                }}
                            >
                                打开对象存储设置
                            </button>
                        </details>
                    </div>
                    {!count && <p role="alert">当前范围没有可展示的制作节点。</p>}
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    {!!progress && (
                        <div className="flex items-center justify-between gap-2" role="status">
                            {progress}
                            <button className="underline" onClick={() => active.current?.abort()}>
                                取消
                            </button>
                        </div>
                    )}
                    {link && (
                        <div className="space-y-1">
                            <div className="flex items-center gap-2">
                                <input
                                    aria-label="只读链接"
                                    readOnly
                                    className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-2 text-xs"
                                    value={link}
                                    onFocus={(e) => e.currentTarget.select()}
                                />
                                <Button size="sm" variant="outline" onClick={() => void copy(link)}>
                                    {copied ? <Check /> : <Copy />}
                                    {copied ? "已复制" : "复制链接"}
                                </Button>
                            </div>
                            <p role="status" className="text-xs text-muted-foreground">
                                {copied ? "链接已复制，可发给客户。" : "链接已生成。可再次点击复制，或选中上方完整地址手动复制。"}
                            </p>
                        </div>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void start("preview")}>
                            <Eye />
                            预览
                        </Button>
                        <Button size="sm" variant="outline" disabled={disabled} onClick={() => void start("file")}>
                            <Download />
                            保存离线文件
                        </Button>
                        {!link &&
                            (configured ? (
                                <Button size="sm" disabled={disabled} onClick={() => void start("link")}>
                                    <Link2 />
                                    生成并复制链接
                                </Button>
                            ) : (
                                <Button
                                    size="sm"
                                    disabled={!!progress}
                                    onClick={() => {
                                        close();
                                        useConfigStore.getState().openConfigDialog(false, "builtin:object-storage");
                                    }}
                                >
                                    <Link2 />
                                    配置分享链接
                                </Button>
                            ))}
                    </div>
                </div>
            )}
        </CanvasDialog>
    );
}
