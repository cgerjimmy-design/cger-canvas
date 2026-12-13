import { useLayoutEffect, useMemo, useState } from "react";
import {attachment} from "./canvas-attachments";
import {toast} from "sonner";
import { savingChat, holdChatDraft, useAgentChatStore, type AgentChatImage } from "@workbench/stores/use-agent-chat-store";

type Draft = { controller: AbortController; images: AgentChatImage[]; adding: boolean };

export function useAgentImages(projectId: string, threadId?: string, draftThread = threadId) {
    const cache = useMemo(() => new Map<string, AgentChatImage[]>(), [projectId]);
    const view = useMemo<{ draft?: Draft }>(() => ({}), [projectId, draftThread]);
    const [images, setImages] = useState<AgentChatImage[]>([]);
    const [adding, setAdding] = useState(false);
    const [error, setError] = useState("");
    useLayoutEffect(() => {
        const draft: Draft = { controller: new AbortController(), images: draftThread && cache.get(draftThread) || [], adding: false };
        view.draft = draft;
        setImages(draft.images); setAdding(false); setError("");
        return () => {
            if (draftThread) {
                if (draft.images.length) cache.set(draftThread, draft.images);
                else cache.delete(draftThread);
            }
            view.draft = undefined;
            draft.controller.abort();
        };
    }, [view]);

    function removeImage(key: string) {
        const draft = view.draft;
        if (!draft) return;
        draft.images = draft.images.filter((image) => image.storageKey !== key);
        setImages((current) => current.filter((image) => image.storageKey !== key));
    }

    type Input=Parameters<typeof attachment>[0];
    async function addImages(files: Input[]|((signal:AbortSignal)=>Promise<Input[]>)) {
        const draft = view.draft;
        const history = useAgentChatStore.getState();
        if (!draft || draft.adding || history.runs.has(draftThread ?? "") || savingChat(history, projectId) || !history.ready || history.storageError || history.activeThreadIds[projectId]!==threadId || threadId && (history.receiving.has(threadId) || history.deletions.has(threadId))) {
            toast.error("当前对话正在处理其他操作或尚未就绪，请稍后再添加。");return false;
        }
        const release = threadId && holdChatDraft(threadId), signal = draft.controller.signal;
        draft.adding = true;
        setAdding(true); setError("");
        try {
            const inputs = typeof files==="function"?await files(signal):files;
            const batch:AgentChatImage[]=[];
            for(const file of inputs) {
                signal.throwIfAborted();
                if(file instanceof File&&!/^(image|video)\//.test(file.type)) continue;
                const item=await attachment(file,signal);
                signal.throwIfAborted();
                if(![...batch,...draft.images].some(i=>i.storageKey===item.storageKey))batch.push(item);
            }
            signal.throwIfAborted();
            draft.images=[...draft.images,...batch];
            setImages(draft.images);
            if(!batch.length&&inputs.length)setError("已在草稿中，或素材类型不支持。");
            return inputs.length>0;
        } catch(cause){
            if(!signal.aborted)setError(typeof files==="function" && cause instanceof Error ? cause.message:"素材添加失败，请检查原文件与存储空间后重试。");
            return false;
        } finally {
            if(release)release();
            draft.adding=false;
            if(!signal.aborted)setAdding(false);
        }
    }

    function capture() {
        const draft = view.draft;
        if (!draft) return;
        const sent = draft.images;
        return { signal: draft.controller.signal, images: sent, received() {
            if (view.draft === draft) for (const image of sent) removeImage(image.storageKey);
        } };
    }

    return { images, adding, error, addImages, removeImage, capture };
}
