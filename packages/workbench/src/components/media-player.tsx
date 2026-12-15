import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { AlertCircle, Play, RefreshCw, X } from "lucide-react";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { readMediaBlob } from "@workbench/services/file-storage";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";
import { network } from "@workbench/services/network/runtime";
import { findPersistedAssetStorageKey } from "@workbench/stores/use-asset-store";

type Source = { kind: "video" | "audio"; storageKey?: string; url?: string; signal?: AbortSignal };
type CanvasSource = { projectId: string; nodeId: string; contributionId: string };
type VideoPlayback = CanvasSource & { storageKey?: string; url?: string; src: string; signal: AbortSignal };
const videoPlaybacks = new WeakMap<HTMLVideoElement, VideoPlayback>();

function releaseMediaElement(element: HTMLMediaElement | null) {
    if (!element) return;
    try {
        element.pause();
        if (element.hasAttribute("src")) {
            element.removeAttribute("src");
            element.load();
        }
    } catch {
        /* ignore detached media cleanup errors */
    }
}

export function readVideoPlayhead(element: HTMLVideoElement | null, projectId: string, nodeId: string, resource: { storageKey?: string; url?: string; contributionId: string }): number {
    const playback = element && videoPlaybacks.get(element);
    if (!element || !playback || playback.signal.aborted || !element.isConnected) throw new PluginError("PLUGIN_OPERATION_FAILED");
    const sameNode = playback.projectId === projectId && playback.nodeId === nodeId;
    const sameResource = playback.contributionId === resource.contributionId && playback.storageKey === resource.storageKey && playback.url === resource.url;
    if (!sameNode || !sameResource || element.getAttribute("src") !== playback.src || element.currentSrc !== element.src || element.error || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !Number.isFinite(element.currentTime)) throw new PluginError("PLUGIN_OPERATION_FAILED");
    return element.currentTime;
}

export function MediaPlayer({ source, read, canvas, className }: { source: Source; read?: (key: string | undefined, url: string | undefined, signal: AbortSignal) => Promise<Blob>; canvas?: CanvasSource; className?: string }) {
    const { kind, storageKey, url, signal: parentSignal } = source;
    const video = useRef<HTMLVideoElement>(null);
    const audio = useRef<HTMLAudioElement>(null);
    const posterVideo = useRef<HTMLVideoElement>(null);
    const current = useRef<((nextPhase?: "idle" | "error" | false) => void) | null>(null);
    const [phase, setPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
    const [posterFailed, setPosterFailed] = useState(false);
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const poster = kind === "video" ? previewUrlFor(storageKey) : undefined;
    // 浏览器无法下载保存的外链视频没有封面图，直接让视频元素加载开头画面作为封面。
    const remotePoster = kind === "video" && !storageKey && url && !posterFailed ? network.url(url) : undefined;
    useEffect(() => {
        setPosterFailed(false);
        if (kind === "video") void loadImagePreview(storageKey);
    }, [kind, storageKey, url]);
    useLayoutEffect(() => {
        setPhase("idle");
        return () => {
            current.current?.(false);
            releaseMediaElement(posterVideo.current);
            releaseMediaElement(video.current);
            releaseMediaElement(audio.current);
        };
    }, [kind, storageKey, url, parentSignal, canvas?.projectId, canvas?.nodeId, canvas?.contributionId]);

    useEffect(() => {
        if (phase === "ready") releaseMediaElement(posterVideo.current);
    }, [phase]);

    const start = async () => {
        const videoElement = kind === "video" ? video.current : null;
        const element = videoElement ?? audio.current;
        if (!element || parentSignal?.aborted) return;
        current.current?.("idle");
        const controller = new AbortController();
        const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
        let ownedUrl: string | undefined;
        const close = (nextPhase: "idle" | "error" | false = "idle") => {
            if (current.current !== close) return;
            current.current = null;
            signal.removeEventListener("abort", cancel);
            element.removeEventListener("error", onMediaError);
            controller.abort();
            if (videoElement && videoPlaybacks.get(videoElement)?.signal === signal) videoPlaybacks.delete(videoElement);
            releaseMediaElement(element);
            if (ownedUrl) {
                URL.revokeObjectURL(ownedUrl);
                ownedUrl = undefined;
            }
            if (nextPhase !== false) setPhase(nextPhase);
        };
        const cancel = () => close("idle");
        const fail = (error: unknown) => {
            if (signal.aborted || current.current !== close) return;
            console.error("[media] playback", error);
            close("error");
            toast.error(kind === "video" ? "视频暂时无法播放，请点击重试。" : "音频暂时无法播放，请点击重试。", workbenchMessageOptions.error);
        };
        let autoRetried = false;
        const onMediaError = () => {
            if (!element.error || signal.aborted || current.current !== close) return;
            if (!autoRetried) {
                autoRetried = true;
                // 首次瞬时加载失败或 1 小时远端临时签名链过期时，优先无感回退本地已持久化的 asset storageKey 并做短延迟自愈重试
                void (async () => {
                    try {
                        await new Promise<void>((resolve, reject) => {
                            const timer = setTimeout(resolve, 300);
                            signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
                        });
                        if (signal.aborted || current.current !== close) return;
                        const persistedKey = storageKey ?? findPersistedAssetStorageKey(kind, { url, nodeId: canvas?.nodeId });
                        const blob = read
                            ? await read(persistedKey, url, signal)
                            : await readMediaBlob(persistedKey, url, { signal, nodeId: canvas?.nodeId, kind });
                        signal.throwIfAborted();
                        if (current.current !== close) return;
                        if (ownedUrl) URL.revokeObjectURL(ownedUrl);
                        const nextSrc = (ownedUrl = URL.createObjectURL(blob));
                        element.setAttribute("src", nextSrc);
                        if (videoElement && canvas) videoPlaybacks.set(videoElement, { ...canvas, storageKey, url, src: nextSrc, signal });
                        setPhase("ready");
                        await element.play().catch((err) => {
                            if (err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "AbortError")) return;
                            throw err;
                        });
                    } catch (retryErr) {
                        fail(retryErr);
                    }
                })();
                return;
            }
            fail(element.error);
        };
        current.current = close;
        signal.addEventListener("abort", cancel, { once: true });
        element.addEventListener("error", onMediaError);
        setPhase("loading");
        try {
            let src: string;
            const resolvedStorageKey = storageKey ?? findPersistedAssetStorageKey(kind, { url, nodeId: canvas?.nodeId });
            if (resolvedStorageKey) {
                const blob = read ? await read(resolvedStorageKey, url, signal) : await readMediaBlob(resolvedStorageKey, url, { signal, nodeId: canvas?.nodeId, kind });
                signal.throwIfAborted();
                src = ownedUrl = URL.createObjectURL(blob);
            } else {
                if (!url) throw new PluginError("PLUGIN_NOT_FOUND");
                src = network.url(url);
            }
            element.setAttribute("src", src);
            if (videoElement && canvas) videoPlaybacks.set(videoElement, { ...canvas, storageKey, url, src, signal });
            setPhase("ready");
            try { await element.play(); }
            catch (error) {
                if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) return;
                throw error;
            }
        } catch (error) { fail(error); }
    };

    const posterStyle = poster ? { backgroundImage: `url(${JSON.stringify(poster)})` } : undefined;

    return <>
        {kind === "video" ? <video ref={video} controls playsInline preload="none" poster={poster} className={cn(className, phase !== "ready" && "hidden")} data-canvas-video={canvas?.nodeId} data-canvas-no-zoom /> : <audio ref={audio} controls preload="none" className={cn(className, phase !== "ready" && "hidden")} data-canvas-no-zoom />}
        {phase !== "ready" ? <button type="button" data-canvas-no-zoom className={cn(className, "relative flex min-h-9 items-center justify-center bg-transparent bg-contain bg-center bg-no-repeat text-sm hover:opacity-85")} style={posterStyle} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => {
            event.stopPropagation();
            if (phase === "loading") current.current?.("idle");
            else void start();
        }}>
            {remotePoster ? <video ref={posterVideo} src={remotePoster} muted playsInline preload="metadata" onLoadedMetadata={(event) => {
                const dur = event.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) event.currentTarget.currentTime = Math.min(0.1, dur / 2);
            }} onError={(event) => {
                console.error("[media] poster", event.currentTarget.error);
                setPosterFailed(true);
            }} className="pointer-events-none absolute inset-0 size-full object-contain" /> : null}
            {phase === "error" ? (
                <span className={cn("relative flex flex-col items-center gap-1.5 rounded-xl px-3 py-2 text-xs", (poster || remotePoster) ? "bg-black/70 text-white" : "bg-destructive/10 text-destructive")}>
                    <span className="inline-flex items-center gap-1.5 font-medium">
                        <AlertCircle className="size-3.5 shrink-0" />
                        {kind === "video" ? "视频加载失败" : "音频加载失败"}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full border border-current/25 px-2.5 py-0.5 text-[11px]">
                        <RefreshCw className="size-3" />点击重试
                    </span>
                </span>
            ) : (
                <span className={cn("relative flex items-center gap-2", (poster || remotePoster) && "rounded-full bg-black/55 px-3 py-1.5 text-white")}>
                    {phase === "loading" ? <><X className="size-4" />取消加载</> : <><Play className="size-4" />{kind === "video" ? "播放视频" : "播放音频"}</>}
                </span>
            )}
        </button> : null}
    </>;
}
