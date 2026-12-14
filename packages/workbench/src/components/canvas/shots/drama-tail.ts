import { nanoid } from "nanoid";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { captureVideoFrame } from "@workbench/lib/canvas/canvas-video-frame";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { createCanvasNode, imageMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { formatConfigReference } from "@infinite-canvas/shared/canvas/config-references";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { availableMedia, nextSpace } from "./graph";
import { identity, indexShots } from "./drama";

export async function attachTails(session: CanvasSession, pairs: { from: string; to: string }[], signal: AbortSignal) {
    const graph = session.getSnapshot();
    const byId = new Map(indexShots(graph.nodes).map((s) => [s.node.id, s]));
    const media = new Map(availableMedia(graph.nodes).map((m) => [m.key, m]));
    const occupied = [...graph.nodes];
    const ops: CanvasDocumentOp[] = [];
    const wire = (fromNodeId: string, toNodeId: string) =>
        ops.push({ type: "connect_nodes", connection: { fromNodeId, toNodeId, id: nanoid() } });
    for (const { from, to } of pairs) {
        const source = media.get(from),
            target = byId.get(to);
        if (
            !target ||
            source?.kind !== "video" ||
            !target.record.previous ||
            byId.get(from)?.record.image !== target.record.previous ||
            target.record.tail ||
            media.has(to) ||
            target.node.metadata?.status === "loading" ||
            target.node.metadata?.videoMode !== "reference" ||
            target.node.metadata?.composerContent !== target.record.motion
        )
            throw Error("接镜条件发生变化，请重新核对。");
        const blob = await captureVideoFrame(source, "last", 0, signal);
        const image = await prepareImage(blob, signal);
        const size = fitNodeSize(image.width, image.height, 320, 260);
        const position = nextSpace(
            occupied,
            { x: target.node.position.x + target.node.width + 240, y: target.node.position.y + 120 },
            size.width,
            size.height,
        );
        const frame = createCanvasNode(CanvasNodeType.Image, position, { ...imageMetadata(image), cgerOutput: true });
        Object.assign(frame, size, { title: source.title + " · 尾帧", position });
        occupied.push(frame);
        ops.push({ type: "add_node", node: frame });
        wire(from, frame.id);
        wire(frame.id, to);
        const motion = "从上一镜尾帧 " + formatConfigReference(frame.id) + " 的姿态开始。\n" + target.record.motion;
        ops.push({
            type: "update_node",
            id: to,
            metadata: {
                composerContent: motion,
                drama: { ...target.record, motion, tail: frame.id, tailSource: from, tailSourceKey: identity(source) },
            },
        });
    }
    signal.throwIfAborted();
    const now = session.getSnapshot();
    if (now.nodes !== graph.nodes || now.connections !== graph.connections) throw Error("画布已有变更，未添加尾帧。请核对后重试。");
    if (ops.length) session.transact(ops, { source: { kind: "ui" } });
}
