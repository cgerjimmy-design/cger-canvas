import { type Direction, videoSize } from "./drama";
import { episodeOf } from "./production-data";
import { nanoid } from "nanoid";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { CanvasNodeType as Type, type CanvasNodeData, type Position } from "@infinite-canvas/shared/canvas/schema/canvas";
import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { applyNodeConfigPatch, createCanvasNode } from "@workbench/lib/canvas/canvas-node-factory";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { bindMentions, mentionLabel } from "@workbench/lib/canvas/linked-media";
import { buildImageSlotCopy } from "../nodes/image-transactions";

export type Media = {
    node: ReadonlyCanvasNode;
    key: string;
    kind: "image" | "video" | "audio";
    title: string;
    storageKey?: string;
    url?: string;
    slot?: string;
};
type Graph = ReturnType<CanvasSession["getSnapshot"]>;
export const numberOf = (title: string) => Number(/^镜头\s*(\d+)\s*·/.exec(title)?.[1] || 0);
export const lastShot = (nodes: Graph["nodes"]) => nodes.reduce((last, n) => Math.max(last, numberOf(n.title)), 0);
export const shotName = (n: number) => "镜头 " + String(n).padStart(2, "0");
export function availableMedia(nodes: Graph["nodes"], variants = false) {
    return nodes.flatMap((node): Media[] => {
        if (!["image", "audio", "video"].includes(node.type)) return [];
        const slots = node.metadata?.images;
        if (variants && node.type === "image" && slots && slots.length > 1) {
            return slots.flatMap((slot, i): Media[] =>
                slot.status === "success" && (slot.content || slot.storageKey)
                    ? [
                          {
                              key: node.id + "/" + slot.id,
                              node,
                              kind: "image",
                              slot: slot.id,
                              title: node.title + " · " + (i + 1),
                              storageKey: slot.storageKey,
                              url: slot.storageKey ? undefined : slot.content,
                          },
                      ]
                    : [],
            );
        }
        const r = readNodeResource(node, "render");
        if (!r || r.kind === "text" || !(r.storageKey || r.url)) return [];
        return [
            {
                node,
                key: node.id,
                kind: r.kind,
                title: node.title,
                storageKey: r.storageKey,
                url: r.storageKey ? undefined : r.url,
            },
        ];
    });
}
export function markedRefs(items: Media[]) {
    const counts = { image: 0, video: 0, audio: 0 };
    return items.map((item) => ({ ...item, nodeId: item.node.id, label: mentionLabel(item.kind, ++counts[item.kind]) }));
}
export type Shot = { drama?: Direction; scene: string; motion: string; seconds: string; line: number; problem?: string };
export function parseShots(raw: string, seconds: string) {
    const shots: Shot[] = [];
    for (const [i, line] of raw.split(/\r?\n|\r/).entries()) {
        if (!line.trim()) continue;
        const fields = line.split(line.includes("\t") ? "\t" : /[|｜]/).map((x) => x.trim());
        const [scene, motion, time] = fields;
        if (!shots.length && /^(画面|镜头描述)$/.test(scene) && /^(运镜|动作|运镜与动作|视频提示词)$/.test(motion)) continue;
        const duration = time?.replace(/\s*(秒|s)$/i, "") || seconds;
        const problem =
            fields.length > 3
                ? "只需画面、运镜、秒数三列"
                : !scene
                  ? "缺少画面描述"
                  : !/^\d+$/.test(duration) || !Number.isSafeInteger(Number(duration)) || Number(duration) < 1
                    ? "秒数应为正整数"
                    : "";
        shots.push({ scene, motion: motion || scene, seconds: String(Number(duration)), line: i + 1, problem });
    }
    return shots;
}
const add = (node: CanvasNodeData): CanvasDocumentOp => ({ type: "add_node", node });
const link = (fromNodeId: string, toNodeId: string): CanvasDocumentOp => ({
    type: "connect_nodes",
    connection: { id: nanoid(), fromNodeId, toNodeId },
});
const commit = (session: CanvasSession, ops: CanvasDocumentOp[], id: string) => {
    session.transact(ops, { source: { kind: "ui" }, selection: { nodeIds: [id], connectionId: null } });
    return id;
};
export function nextSpace(nodes: Graph["nodes"], center: Position, width: number, height: number) {
    const left = center.x - width / 2;
    let top = center.y - 120;
    const overlaps = nodes
        .filter((n) => n.position.x + n.width + 84 > left && n.position.x < left + width + 84)
        .sort((a, b) => a.position.y - b.position.y);
    for (const n of overlaps) {
        if (n.position.y > top + height + 84) break;
        top = Math.max(top, n.position.y + n.height + 84);
    }
    return { x: left, y: top };
}

export function addShots(session: CanvasSession, center: Position, shots: Shot[], ratio: string, style: string, refs: Media[]) {
    if (!shots.length || shots.some((s) => s.problem)) throw Error("请先修正分镜内容。");
    const { nodes } = session.getSnapshot(),
        last = lastShot(nodes);
    const latest = new Map(availableMedia(nodes).map((m) => [m.key, m]));
    for (const ref of [...refs, ...shots.flatMap((row) => row.drama?.refs ?? [])]) {
        const m = latest.get(ref.key);
        if (!m || m.kind !== ref.kind || m.storageKey !== ref.storageKey || m.url !== ref.url)
            throw Error("参考素材已发生变化，请重新选择。");
    }
    const width = ratio === "9:16" ? 162 : ratio === "16:9" ? 512 : 288;
    const { x, y } = nextSpace(nodes, center, 340 + 2 * (width + 108), shots.length * 400 - 112);
    const ops: CanvasDocumentOp[] = [];
    let first = "",
        previousImage = "";
    for (const [i, shot] of shots.entries()) {
        const labels = markedRefs(shot.drama?.refs ?? refs);
        const imageRefs = labels.filter((r) => r.kind === "image");
        const otherRefs = labels.filter((r) => r.kind !== "image");
        const previous = shot.drama?.join ? previousImage : "";
        const direction = bindMentions(
            [shot.drama?.direction ?? style.trim(), previous && "延续上一镜的人物位置、光向与道具状态 " + formatConfigReference(previous)]
                .filter(Boolean)
                .join("\n"),
            imageRefs,
        );
        const title = shotName(last + i + 1),
            top = y + i * 400;
        const make = (type: Type, left: number, w: number, label: string, metadata: CanvasNodeData["metadata"]) => {
            const n = createCanvasNode(type, { x: left, y: top }, metadata);
            Object.assign(n, { title: title + " · " + label, position: { x: left, y: top }, width: w, height: 288 });
            ops.push(add(n));
            return n;
        };
        const text = make(Type.Text, x, 340, "文字", { content: shot.scene, status: "success" });
        const image = make(Type.Image, x + 448, width, "分镜图", {
            size: ratio,
            count: 1,
            composerContent: direction,
        });
        const motion = bindMentions(shot.motion, [{ nodeId: image.id, label: mentionLabel("image", 1) }, ...otherRefs]);
        const video = make(Type.Video, x + 556 + width, width, "视频", {
            size: videoSize(ratio),
            seconds: shot.seconds,
            videoMode: "reference",
            composerContent: motion,
            ...(shot.drama ? { drama: { ...shot.drama.record, image: image.id, text: text.id, previous, direction, motion } } : {}),
        });
        first ||= image.id;
        if (previous) ops.push(link(previous, image.id));
        previousImage = image.id;
        ops.push(link(text.id, image.id), link(image.id, video.id));
        for (const ref of labels) ops.push(link(ref.nodeId, ref.kind === "image" ? image.id : video.id));
    }
    return commit(session, ops, first);
}

// Only copy generation inputs. The previous output, tasks and outgoing wires stay on the original.
export function branch(session: CanvasSession, id: string, options: {
    replace?: { from: string; to: string };
    metadata?: CanvasNodeData["metadata"];
    finalize?: (id: string) => CanvasNodeData["metadata"];
} = {}) {
    const { nodes, connections } = session.getSnapshot();
    const n = nodes.find((n) => n.id === id);
    if (!n || !["video", "image"].includes(n.type)) throw Error("原节点已不存在。");
    const m = n.metadata;
    const { replace } = options;
    // A version may outlive the original. Keep its budget binding even if the
    // root node disappears, without inheriting adoption, order or lock state.
    const parent = m?.versionOf && nodes.find(v => v.id === m.versionOf && v.type === n.type);
    const episode = n.type === "video" ? episodeOf(parent || n) : undefined;
    if (episode && episode.length > 100) throw Error("请先将集数名称改为 100 字以内。");
    const links = connections.filter(c => c.toNodeId === n.id);
    if (replace && (m?.videoPromptPolicy === "saved" || !links.some(c => c.fromNodeId === replace.from) ||
        links.some(c => c.fromNodeId === replace.to) || replace.to === n.id || !nodes.some(node => node.id === replace.to)))
        throw Error("请选直接连入镜头的参考和未重复连接的新素材。");
    const prompt = m?.composerContent ?? m?.prompt ?? "";
    const composerContent = replace ? parseComposerTokens(prompt).map(t =>
        t.type === "reference" && t.nodeId === replace.from ? formatConfigReference(replace.to) : t.value).join("") : prompt;
    const copy = applyNodeConfigPatch(createCanvasNode(n.type, n.position), {
        composerContent,
        videoPromptPolicy: m?.videoPromptPolicy,
        references: m?.videoPromptPolicy === "saved" ? m.references : undefined,
        size: m?.size,
        model: m?.model,
        quality: m?.quality,
        seconds: m?.seconds,
        vquality: m?.vquality,
        videoMode: m?.videoMode,
        generateAudio: m?.generateAudio,
        watermark: m?.watermark,
        background: m?.background,
        count: 1,
        ...options.metadata,
        ...(episode ? { productionEpisode: episode } : {}),
        versionOf: m?.versionOf || n.id,
    });
    if (options.finalize) copy.metadata = { ...copy.metadata, ...options.finalize(copy.id) };
    const base = n.title.replace(/ · 版本 \d+$/, "");
    const titles = new Set(nodes.map((n) => n.title));
    let index = 2;
    while (titles.has(base + " · 版本 " + index)) index++;
    copy.title = base + " · 版本 " + index;
    copy.position = nextSpace(nodes, { x: n.position.x + n.width / 2, y: n.position.y + n.height + 216 }, copy.width, copy.height);
    return commit(session, [add(copy), ...links.map(c => link(c.fromNodeId === replace?.from ? replace.to : c.fromNodeId, copy.id))], copy.id);
}

export function imageToVideo(session: CanvasSession, media: Media) {
    const { nodes } = session.getSnapshot();
    const n = nodes.find((n) => n.id === media.node.id);
    if (!n || media.kind !== "image") throw Error("请重新选择画面。");
    const ops: CanvasDocumentOp[] = [];
    const img = media.slot ? buildImageSlotCopy(n, media.slot, nanoid()) : n;
    let cx = n.position.x + n.width + 270;
    if (media.slot) {
        img.position = nextSpace(nodes, { x: cx, y: n.position.y + 120 }, img.width, img.height);
        img.title = media.title + " · 选用";
        ops.push(add(img));
        cx += img.width / 2 + 290;
    }
    const ratio = (img.metadata?.naturalWidth || img.width) / (img.metadata?.naturalHeight || img.height);
    const v = applyNodeConfigPatch(createCanvasNode(Type.Video, n.position), {
        size: ratio < 0.87 ? "720x1280" : ratio > 1.15 ? "1280x720" : "720x720",
        videoMode: "frames",
        composerContent: formatConfigReference(img.id) + " 作为首帧。",
    });
    v.title = media.title + " · 视频";
    v.position = nextSpace([...nodes, img], { x: cx, y: img.position.y + 120 }, v.width, v.height);
    return commit(session, [...ops, add(v), link(img.id, v.id)], v.id);
}
