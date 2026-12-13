import { create } from "zustand";
import { persist } from "zustand/middleware";


import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import type { CanvasAgentSnapshot } from "@workbench/lib/canvas/canvas-agent-ops";

export type AgentCanvasContext = { view?: import("@workbench/lib/canvas/canvas-view").CanvasViewController | null; session?: import("@workbench/lib/canvas/canvas-session").CanvasSession; signal: AbortSignal; snapshot: CanvasAgentSnapshot; applyOps: (ops?: CanvasAgentOp[]) => Promise<CanvasAgentSnapshot> };
type AgentStore = {
    width: number;
    panelOpen: boolean;
    panelClosing: boolean;
    activeTab: "chat" | "history" | "mcp" | "workflow" | "memory";
    canvasContext: AgentCanvasContext | null;
    setAgentState: (patch: Partial<Pick<AgentStore, "width" | "activeTab">>) => void;
    setCanvasContext: (context: AgentCanvasContext | null) => void;
    openPanel: () => void;
    closePanel: () => void;
    togglePanel: () => void;
};

export const CANVAS_AGENT_PANEL_MOTION_MS = 500;
export const useAgentStore = create<AgentStore>()(persist((set, get) => ({
    width: 440,
    panelOpen: false,
    panelClosing: false,
    activeTab: "chat",
    canvasContext: null,
    setAgentState: (patch) => set(patch),
    setCanvasContext: (canvasContext) => set({ canvasContext }),
    openPanel: () => set({ panelOpen: true, panelClosing: false }),
    closePanel: () => {
        set({ panelOpen: false, panelClosing: true });
        setTimeout(() => { if (get().panelClosing) set({ panelClosing: false }); }, CANVAS_AGENT_PANEL_MOTION_MS);
    },
    togglePanel: () => get().panelOpen ? get().closePanel() : get().openPanel(),
}), { name: "infinite-canvas:agent_panel", partialize: ({ width }) => ({ width }) }));
