import { create } from "zustand";

// 仅在当前页面展示，项目、分享和撤销记录均不写入临时下载信息。
type Progress = { label: string; refresh?: (() => void) | null };
export const useVideoProgress = create<Map<string, Progress>>(() => new Map());
export const videoProgressKey = (projectId: string, nodeId: string) => JSON.stringify([projectId, nodeId]);

export function trackVideo(projectId: string, nodeId: string, signal: AbortSignal) {
    const key = videoProgressKey(projectId, nodeId);
    let current: Progress | undefined;
    function show(label: string, refresh?: (() => void) | null) {
        if (signal.aborted) return;
        current = { label, refresh };
        useVideoProgress.setState(new Map(useVideoProgress.getState()).set(key, current), true);
    }
    function clear() {
        const state = useVideoProgress.getState();
        if (!current || state.get(key) !== current) return;
        const next = new Map(state);
        next.delete(key);
        useVideoProgress.setState(next, true);
    }
    return { show, clear };
}
