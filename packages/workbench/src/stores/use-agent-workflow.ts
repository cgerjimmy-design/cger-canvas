import { create } from "zustand";
import { builtInStudio, studioInstructions, studioSections, type StudioPreferences } from "@workbench/lib/agent/studio-workflow";
import { storage } from "@workbench/services/storage/runtime";

const key = "cger:agent:zy-studio";
type WorkflowState = {
    index: number;
    saved: StudioPreferences;
    draft?: StudioPreferences;
    state: "loading" | "ready" | "saving" | "error";
    message: string;
};
export const useAgentWorkflow = create<WorkflowState>(() => ({ index: 0, saved: builtInStudio, state: "loading", message: "" }));
let loading: Promise<void> | undefined;

export function loadWorkflow() {
    if (loading) return loading;
    useAgentWorkflow.setState({ state: "loading", message: "" });
    loading = storage.preferences
        .getItem<StudioPreferences>(key)
        .then((record) => {
            const saved: StudioPreferences = { enabled: record?.enabled !== false, edits: {} };
            for (const { id } of studioSections) {
                const value = record?.edits?.[id];
                if (typeof value === "string") saved.edits[id] = value;
            }
            useAgentWorkflow.setState({ saved, state: "ready" });
        })
        .catch(() => {
            loading = undefined;
            useAgentWorkflow.setState({ state: "error", message: "无法读取本机工作流。本次对话不附加工作流，请重试。" });
        });
    return loading;
}

export async function saveWorkflow() {
    const { state, draft } = useAgentWorkflow.getState();
    if (state !== "ready" || !draft) return;
    useAgentWorkflow.setState({ state: "saving", message: "" });
    try {
        await storage.preferences.setItem(key, draft);
        useAgentWorkflow.setState({ saved: draft, draft: undefined, state: "ready", message: "已保存，从下一条消息生效。" });
    } catch {
        useAgentWorkflow.setState({ state: "ready", message: "本机保存失败，草稿已保留。请检查可用空间后重试。" });
    }
}

export async function agentWorkflow() {
    await loadWorkflow();
    const { state, saved } = useAgentWorkflow.getState();
    return state === "error" ? "" : studioInstructions(saved);
}
