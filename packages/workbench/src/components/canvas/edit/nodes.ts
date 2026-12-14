import { nanoid } from "nanoid";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { formatConfigReference } from "@infinite-canvas/shared/canvas/config-references";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { audioMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { uploadMediaFile } from "@workbench/services/file-storage";
import { captureVideoFrame } from "@workbench/lib/canvas/canvas-video-frame";
import type { Retake } from "./retake";
import type { Piece } from "./media";

type Add = { data: Blob; title: string };
export async function insertMedia(
    session: CanvasSession,
    items: Add[],
    parent: string | undefined,
    next: boolean,
    signal: AbortSignal,
    retake?: Retake & { note: string },
) {
    const made: CanvasNodeData[] = [];
    for (const item of items) {
        signal.throwIfAborted();
        const origin = { x: 0, y: 0 };
        let node;
        if (item.data.type.startsWith("image")) {
            const image = await prepareImage(item.data, signal);
            node = createCanvasNode(CanvasNodeType.Image, origin, imageMetadata(image));
            Object.assign(node, fitNodeSize(image.width, image.height, 420, 420));
        } else {
            const video = item.data.type.startsWith("video");
            const saved = await uploadMediaFile(item.data, video ? "video" : "audio", signal);
            node = video
                ? createCanvasNode(CanvasNodeType.Video, origin, videoMetadata(saved))
                : createCanvasNode(CanvasNodeType.Audio, origin, audioMetadata(saved));
            if (video && saved.width && saved.height) Object.assign(node, fitNodeSize(saved.width, saved.height, 420, 420));
        }
        node.metadata = { ...node.metadata, cgerOutput: true };
        node.title = item.title;
        made.push(node);
    }
    signal.throwIfAborted();
    const all = session.getSnapshot().nodes;
    const from = all.find((n) => n.id === parent);
    let x = from ? from.position.x + from.width + 96 : Math.max(0, ...all.map((n) => n.position.x + n.width + 96));
    const y = from?.position.y ?? 0;
    const ops: CanvasDocumentOp[] = [];
    const prior = [...all];
    function place(node: CanvasNodeData, upstream: string[]) {
        let top = y;

        for (;;) {
            const collisions = prior.filter(
                (n) =>
                    n.position.x < x + node.width &&
                    n.position.x + n.width > x &&
                    n.position.y < top + node.height &&
                    n.position.y + n.height > top,
            );
            if (!collisions.length) break;
            top = Math.max(...collisions.map((n) => n.position.y + n.height + 48));
        }
        node.position = { x, y: top };
        prior.push(node);
        ops.push({ type: "add_node", node });
        for (const id of upstream) ops.push({ type: "connect_nodes", connection: { id: nanoid(), fromNodeId: id, toNodeId: node.id } });
    }
    for (const media of made) place(media, from && media.type === "image" ? [from.id] : []);
    let focus = made[0];
    if (next) {
        x += Math.max(...made.map((n) => n.width)) + 96;
        const prompt =
            made.map((n) => formatConfigReference(n.id) + (n.type === "image" ? " 作为下一镜的起始画面" : " 作为角色音色参考")).join("，") +
            "。";
        focus = createCanvasNode(
            CanvasNodeType.Video,
            { x: 0, y: 0 },
            {
                composerContent: prompt,
                ...(from?.type === "video"
                    ? {
                          model: from.metadata?.model,
                          seconds: from.metadata?.seconds,
                          size: from.metadata?.size,
                          vquality: from.metadata?.vquality,
                      }
                    : {}),
                videoMode: made.some((n) => n.type === "audio") ? "reference" : "frames",
            },
        );
        if (retake) {
            const { note, ...range } = retake;
            focus.title = "局部重拍 · " + range.start.toFixed(2) + "–" + range.end.toFixed(2) + "s";
            focus.metadata = {
                ...focus.metadata,
                retake: range,
                videoMode: "frames",
                seconds: String(Math.ceil(range.end - range.start)),
                composerContent: [
                    formatConfigReference(made[0].id) +
                        " 作为起始画面，" +
                        formatConfigReference(made[1].id) +
                        " 作为结束画面。保持人物身份、光向和动作衔接。",
                    note,
                ]
                    .filter(Boolean)
                    .join("\n"),
            };
        } else focus.title = "下一镜";
        place(
            focus,
            made.map((n) => n.id),
        );
    }
    session.transact(ops, { source: { kind: "ui" }, selection: { nodeIds: [focus.id], connectionId: null } });
    return focus;
}
export async function frameAt(piece: Piece, time: number, signal: AbortSignal): Promise<Add> {
    const at = Math.max(piece.start, Math.min(piece.end - 0.001, time));
    const data = await captureVideoFrame({ url: piece.media.src }, "current", at, signal);
    return { data, title: piece.media.title + " · " + at.toFixed(3) + "s" };
}
