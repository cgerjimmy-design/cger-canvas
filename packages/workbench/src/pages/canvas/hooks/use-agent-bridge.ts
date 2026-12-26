import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { executeCanvasAgentOps, type CanvasAgentSnapshot } from "@workbench/lib/canvas/canvas-agent-ops";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { ContextMenuState } from "@workbench/types/canvas";

type AgentBridgeParams = {
    session: CanvasSession;
    view: import("@workbench/lib/canvas/canvas-view").CanvasViewController | null;
    title: string;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
};

/** 工具先准备完整批次，再向发起时的项目会话提交一次事务。 */
export function useAgentBridge({ session, view, title, setContextMenu }: AgentBridgeParams) {
    const frame = useSyncExternalStore(session.subscribe, session.getRenderFrame);
    const snapshot = "read" in frame ? frame.base : frame;
    const setAgentCanvasContext = useAgentStore((state) => state.setCanvasContext);
    const agentSnapshot = useMemo<CanvasAgentSnapshot>(() => ({ projectId: session.projectId, title, get nodes() { return "read" in frame ? frame.read().nodes : snapshot.nodes; }, connections: snapshot.connections, selectedNodeIds: snapshot.selection.nodeIds, viewport: snapshot.viewport }), [session, snapshot, frame, title]);
    const applyAgentOps = useCallback(async (ops: CanvasAgentOp[] = []) => {
        const snapshot = await executeCanvasAgentOps(session, title, ops);
        session.signal.throwIfAborted();
        setContextMenu(null);
        return snapshot;
    }, [session, setContextMenu, title]);
    useLayoutEffect(() => {
        if (!session.signal.aborted) setAgentCanvasContext({ session, view, signal: session.signal, snapshot: agentSnapshot, applyOps: applyAgentOps });
    }, [agentSnapshot, applyAgentOps, session, view, setAgentCanvasContext]);
    useLayoutEffect(() => {
        const close = () => {
            if (useAgentStore.getState().canvasContext?.signal === session.signal) setAgentCanvasContext(null);
        };
        session.signal.addEventListener("abort", close, { once: true });
        if (session.signal.aborted) close();
        return () => { session.signal.removeEventListener("abort", close); close(); };
    }, [session, setAgentCanvasContext]);

    return { applyAgentOps };
}
