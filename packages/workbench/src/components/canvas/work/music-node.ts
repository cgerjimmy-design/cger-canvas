import { nanoid } from "nanoid";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { Position } from "@infinite-canvas/shared/canvas/schema/canvas";
import { createCanvasNode } from "@workbench/lib/canvas/canvas-node-factory";
import { nextSpace } from "../shots/graph";

export function addMusicNode(session: CanvasSession, center: Position, prompt: string, textIds: string[] = []) {
    const node = createCanvasNode("audio", center, { composerContent: prompt, googleMusic: {} });
    node.title = "Google 音乐";
    node.position = nextSpace(session.getSnapshot().nodes, center, node.width, node.height);
    session.transact(
        [
            { type: "add_node", node },
            ...textIds.map((fromNodeId) => ({
                type: "connect_nodes" as const,
                connection: { id: nanoid(), fromNodeId, toNodeId: node.id },
            })),
        ],
        { source: { kind: "ui" }, selection: { nodeIds: [node.id], connectionId: null } },
    );
    return node.id;
}
