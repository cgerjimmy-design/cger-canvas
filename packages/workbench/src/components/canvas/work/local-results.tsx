import { useEffect, useRef, useState } from "react";
import { Check, FolderOpen, FolderPlus, HardDrive, LoaderCircle, RefreshCw, TriangleAlert, X } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { toast } from "sonner";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { CanvasDialog } from "../canvas-dialog";
import { hasHost, post } from "./bridge";
import { canPick, changeFolder, initialStatus, watchOriginals } from "./originals";

const win = /Windows/i.test(navigator.userAgent);
const warning = "项目文件请尽量放到 D 盘或其他非系统盘，避免视频占满 C 盘。";
export function LocalResults({ session }: { session: CanvasSession }) {
    const [state, setState] = useState(initialStatus);
    const [open, setOpen] = useState(false);
    const [tip, setTip] = useState(() => win && session.getSnapshot().nodes.length === 0);
    const [picking, setPicking] = useState(false);
    const watcher = useRef<ReturnType<typeof watchOriginals> | null>(null);
    useEffect(() => {
        const w = watchOriginals(session, setState);
        watcher.current = w;
        return () => { w.close(); watcher.current = null; };
    }, [session]);
    const { root, busy, copied, remote, message, total } = state;
    const alert = !!message || remote > 0;
    const Icon = busy ? LoaderCircle : alert ? TriangleAlert : root ? Check : HardDrive;
    const label = busy ? "核对原件" : remote ? remote + " 项待下载" : message ? "待补存" : root ? "项目文件夹" : "本机保存";
    const pick = async (forget = false) => {
        if (picking) return;
        if (forget && !confirm("解除当前画布与文件夹的关联？已保存的文件会保留。")) return;
        setPicking(true);
        try {
            if (await changeFolder(session.projectId, forget)) setTip(false);
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("无法设置项目目录，请检查写入权限或改选其他文件夹。");
        } finally { setPicking(false); }
    };
    return <>
        <button type="button" aria-label="生成结果本机保存" data-originals-status title={message || root || "设置项目文件夹，自动保存生成原件"}
            onClick={() => { setTip(false); setOpen(true); }}
            className={"pointer-events-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-xs hover:bg-muted " + (alert ? "text-amber-700 dark:text-amber-300" : "")}>
            <Icon className={"size-4 " + (busy ? "animate-spin" : root && !alert ? "text-emerald-600 dark:text-emerald-400" : "")} />
            <span className="hidden lg:inline" aria-live="polite">{label}</span>
        </button>
        {tip && !root && !busy && <div role="status" className="pointer-events-auto absolute left-4 top-full flex max-w-[calc(100vw-32px)] flex-wrap items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg">
            <HardDrive className="size-4" /><span>{warning}</span>
            <button className="font-semibold underline" onClick={() => { setTip(false); setOpen(true); }}>设置保存位置</button>
            <button aria-label="关闭磁盘提示" onClick={() => setTip(false)}><X className="size-4" /></button>
        </div>}
        <CanvasDialog title="生成结果本机保存" open={open} onClose={() => setOpen(false)} width={486}>
            <div className="space-y-4 text-sm">
                <div className="rounded-lg border p-3">
                    <p className="flex items-center gap-2 font-medium"><FolderOpen className="size-4" />{root ? "自动保存到项目文件夹" : "当前保存在本机应用库"}</p>
                    <p className="mt-2 break-all text-xs leading-5 text-muted-foreground">{root || "还没有独立文件副本。请选择本画布专用的本地目录，避免清理应用或浏览器数据时丢失原件。"}</p>
                    {win && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{/^c:[\\/]/i.test(root) ? "当前项目在 C 盘。 " : ""}{warning}</p>}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">生成结果按文字、图片、视频和音频分别存入 01、04、05、06 目录。选择或更换目录后会补存已有结果。云端只临时保留，建议在 48 小时内确认本机原件。</p>
                <div className="space-y-1 text-xs" aria-live="polite">
                    <p>{busy ? "正在核对原件…" : root ? "项目目录已保存 " + copied + " / " + total + " 项" : "本机已登记 " + total + " 项"}</p>
                    {remote > 0 && <p className="text-amber-700 dark:text-amber-300">{remote} 项只有临时链接。补存会从原地址下载，过期后可能无法找回。</p>}
                    {message && <p role="alert" className="text-destructive">{message}</p>}
                    {!canPick && <p>此浏览器无法直接写目录，请使用桌面版或导出画布备份。</p>}
                </div>
                <div className="flex flex-wrap gap-2">
                    {canPick && <Button size="sm" disabled={picking} onClick={() => void pick()}><FolderPlus />{root ? "更换文件夹" : "选择项目文件夹"}</Button>}
                    {root && hasHost && <Button size="sm" variant="outline" onClick={() => void post(session.projectId, "folderReveal", { parts: [] }).catch(() => toast.error("无法打开此文件夹。"))}>打开目录</Button>}
                    <Button size="sm" variant="outline" disabled={busy || picking} onClick={() => watcher.current?.retry()}><RefreshCw />检查并补存</Button>
                    {root && <Button size="sm" variant="ghost" disabled={picking} onClick={() => void pick(true)}>解绑</Button>}
                </div>
            </div>
        </CanvasDialog>
    </>;
}
