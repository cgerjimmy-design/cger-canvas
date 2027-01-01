import { Sha256Stream } from "@infinite-canvas/shared/utils/crypto-hash";
import type { AiTextMessage } from "@infinite-canvas/shared/model-execution";

import { bindMentions, compact, createLooseMentionRegExp, mentionLabel, resolveMentions } from "@workbench/lib/canvas/linked-media";
import { imageReferenceLabel } from "@workbench/lib/image-reference-prompt";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import type { ReadonlyCanvasNode, ReadonlyCanvasConnection } from "@infinite-canvas/plugin-sdk";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { getGenerationResourceNodes, getGroupResourceNodes } from "@workbench/lib/canvas/canvas-resource-references";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";

export type NodeGenerationContext = {
    prompt: string;
    signal: AbortSignal;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

type NodeGenerationResourceInput = {
    nodeId: string;
    signal: AbortSignal;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
};

type NodeGenerationGroupInput = {
    nodeId: string;
    type: "group";
    title: string;
    children: NodeGenerationResourceInput[];
};

export type NodeGenerationInput = NodeGenerationResourceInput | NodeGenerationGroupInput;

function usesComposerSelection(inputs: NodeGenerationInput[], tokens: ReturnType<typeof parseComposerTokens>) {
    return tokens.some((token) => token.type === "reference" && inputs.some(i => i.nodeId === token.nodeId && (i.type === "group" || i.type === "text")));
}

function bindPromptWithInputs(inputs: NodeGenerationInput[], prompt: string): string {
    const resourceInputs = flattenGenerationInputs(inputs);
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    return bindMentions(
        prompt,
        resourceInputs.map((item) => ({
            nodeId: item.nodeId,
            kind: item.type,
            label: mentionLabel(item.type, ++counts[item.type]),
        })),
    );
}

// A text or group token switches generation to the explicitly selected inputs.
export function hasQuotedVideo(inputs: NodeGenerationInput[], prompt: string) {
    const tokens = parseComposerTokens(bindPromptWithInputs(inputs, prompt));
    const selected = usesComposerSelection(inputs, tokens)
        ? inputs.filter(input => tokens.some(t => t.type === "reference" && t.nodeId === input.nodeId))
        : inputs;
    return flattenGenerationInputs(selected).some(resource => !!resource.video);
}

export function buildNodeGenerationContext(nodeId: string, nodes: readonly ReadonlyCanvasNode[], connections: readonly ReadonlyCanvasConnection[], prompt: string, binding?: ScopeBinding): NodeGenerationContext {
    const inputs = buildNodeGenerationInputs(nodeId, nodes, connections, "execute", binding);
    const boundPrompt = bindPromptWithInputs(inputs, prompt);
    const tokens = parseComposerTokens(boundPrompt);
    if (usesComposerSelection(inputs, tokens)) {
        return buildComposerGenerationContext(inputs, tokens);
    }

    const resourceInputs = flattenGenerationInputs(inputs);
    prompt = resolveMentions(boundPrompt, resourceInputs);
    let textIndex = 0;
    const upstreamText = resourceInputs.flatMap((input) => (input.text ? [textBlock(generationLabel("text", textIndex++), input.text)] : [])).join("\n\n");
    const referenceImages = resourceInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = resourceInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = resourceInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: upstreamText ? `${prompt}\n\n${upstreamText}` : prompt,
        signal: AbortSignal.any(resourceInputs.map((input) => input.signal)),
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: resourceInputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], tokens: ReturnType<typeof parseComposerTokens>): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationResourceInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const signals: AbortSignal[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    let nextPrompt = "";

    for (const token of tokens) {
        if (token.type === "text") {
            nextPrompt += token.value;
            continue;
        }
        const input = inputByNodeId.get(token.nodeId);
        if (input) {
            const labels = flattenGenerationInputs([input]).map((resource) => {
                let label = labelByNodeId.get(resource.nodeId);
                if (!label) {
                    label = generationLabel(resource.type, counts[resource.type]++);
                    labelByNodeId.set(resource.nodeId, label);
                    signals.push(resource.signal);
                    if (resource.type === "text") textBlocks.push(textBlock(label, resource.text || ""));
                    else selectedInputs.push(resource);
                }
                return resource.type === "text" ? `【${label}】` : label;
            });
            nextPrompt += labels.join("、");
        }
    }

    if (textBlocks.length) nextPrompt = `${nextPrompt}\n\n${textBlocks.join("\n\n")}`;
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: nextPrompt,
        signal: AbortSignal.any(signals),
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

export function buildNodeGenerationInputs(nodeId: string, nodes: readonly ReadonlyCanvasNode[], connections: readonly ReadonlyCanvasConnection[], mode: "render" | "execute" = "render", binding?: ScopeBinding): NodeGenerationInput[] {
    return getGenerationResourceNodes(nodeId, nodes, connections, mode, binding).flatMap((node): NodeGenerationInput[] => {
        if (node.type === CanvasNodeType.Group) {
            const children = getGroupResourceNodes(node.id, nodes, mode, binding).flatMap((child) => readNodeGenerationResource(child, mode, binding));
            return children.length ? [{ nodeId: node.id, type: "group", title: node.title, children }] : [];
        }
        return readNodeGenerationResource(node, mode, binding);
    });
}

function flattenGenerationInputs(inputs: NodeGenerationInput[]) {
    const resources = inputs.flatMap((input) => (input.type === "group" ? input.children : [input]));
    return [...new Map(resources.map((input) => [input.nodeId, input])).values()];
}

function readNodeGenerationResource(node: ReadonlyCanvasNode, mode: "render" | "execute", binding?: ScopeBinding): NodeGenerationResourceInput[] {
    const resource = readNodeResource(node, mode, binding);
    if (resource?.kind === "image" && (resource.storageKey || resource.url)) return [{ nodeId: node.id, signal: resource.signal, type: "image", title: node.title, image: { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata?.mimeType || "image/png", dataUrl: resource.url, storageKey: resource.storageKey, bytes: node.metadata?.bytes, width: node.metadata?.naturalWidth, height: node.metadata?.naturalHeight } }];
    if (resource?.kind === "video" && (resource.storageKey || resource.url)) return [{ nodeId: node.id, signal: resource.signal, type: "video", title: node.title, video: { id: node.id, name: `${node.title || node.id}.mp4`, type: node.metadata?.mimeType || "video/mp4", url: resource.url, storageKey: resource.storageKey, bytes: node.metadata?.bytes, width: node.metadata?.naturalWidth, height: node.metadata?.naturalHeight, durationMs: node.metadata?.durationMs } }];
    if (resource?.kind === "audio" && (resource.storageKey || resource.url)) return [{ nodeId: node.id, signal: resource.signal, type: "audio", title: node.title, audio: { id: node.id, name: `${node.title || node.id}.mp3`, type: node.metadata?.mimeType || "audio/mpeg", url: resource.url, storageKey: resource.storageKey, durationMs: node.metadata?.durationMs } }];
    if (resource?.kind === "text" && resource.text) return [{ nodeId: node.id, signal: resource.signal, type: "text", title: node.title, text: resource.text }];
    return [];
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl, storageKey: image.storageKey } }))],
        },
    ];
}

function textBlock(label: string, text: string) {
    return `【${label}】\n${text}`;
}

function generationLabel(type: NodeGenerationResourceInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return "参考视频" + ` ${index + 1}`;
    if (type === "audio") return "参考音频" + ` ${index + 1}`;
    return `文本${index + 1}`;
}


export type VideoPolicy = "locked" | "linked" | "selected" | "saved";
export type VideoContext = NodeGenerationContext & {
    rows: { label: string; title: string; nodeId: string; included: boolean; kind: string; detail?: string }[];
    errors: string[];
    policy: VideoPolicy;
};

// The order shown by the reference bar defines the slot numbers. Never infer a
// different order from the order in which the director mentions the actors.
export function assembleVideo(inputs: NodeGenerationInput[], source: string, policy: VideoPolicy = "locked"): VideoContext {
    const all = flattenGenerationInputs(inputs);
    const groups = new Map(inputs.filter(i => i.type === "group").map(i => [i.nodeId, i.children]));
    const byId = new Map(all.map(i => [i.nodeId, i]));
    const tokens = parseComposerTokens(bindPromptWithInputs(inputs, source));
    const chosen = new Set<string>();
    const errors: string[] = [];
    const expand = (id: string) => groups.get(id) ?? (byId.has(id) ? [byId.get(id)!] : []);
    for (const token of tokens) {
        if (token.type === "text") {
            const missing = token.value.match(createLooseMentionRegExp());
            if (missing) errors.push("缺少对应素材 " + missing.join("、"));
            if (token.value.includes("@[node:")) errors.push("引用标记不完整，请重新选择。");
            continue;
        }
        const items = expand(token.nodeId);
        if (!items.length) errors.push("引用已断开，请重新连接或移除标记。");
        for (const item of items) chosen.add(item.nodeId);
    }
    const hasText = all.some(i => i.type === "text" && chosen.has(i.nodeId));
    if (policy === "locked" && hasText) errors.push("正文中含文本引用，请移除引用或切换至合并文本。");
    const selected = all.filter(i => {
        if (policy === "selected") return chosen.has(i.nodeId);
        if (i.type !== "text") return true;
        return policy === "linked" && (!hasText || chosen.has(i.nodeId));
    });
    const labels = new Map<string, string>();
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    for (const item of selected) labels.set(item.nodeId, compact(mentionLabel(item.type, ++counts[item.type])));
    const rows = all.map(i => ({ label: labels.get(i.nodeId) ?? "未发送", title: i.title || i.nodeId,
        nodeId: i.nodeId, included: labels.has(i.nodeId), kind: i.type,
        detail: [i.image?.type || i.video?.type || i.audio?.type, (i.video?.durationMs || i.audio?.durationMs)
            ? (((i.video?.durationMs ?? i.audio?.durationMs) || 0) / 1000).toFixed(2) + " 秒" : ""].filter(Boolean).join(" · ") }));
    const content = tokens.map(t => t.type === "text" ? t.value : expand(t.nodeId).map(i => {
        const label = labels.get(i.nodeId);
        return !label ? t.value : i.type === "text" ? "【" + label + "】" : label;
    }).join("、") || t.value).join("");
    const blocks = selected.filter(i => i.type === "text").map(i => textBlock(labels.get(i.nodeId)!, i.text || ""));
    const prompt = [content, ...blocks].join("\n\n");
    if (blocks.length && policy === "selected" && all.some(i => i.type !== "text" && !labels.has(i.nodeId)) &&
        blocks.some(text => createLooseMentionRegExp().test(text))) errors.push("合并文本含素材编号，按点名筛选会改变编号。请使用合并文本模式或先明确引用。");
    if (blocks.some(text => parseComposerTokens(bindPromptWithInputs(selected, text)).some(t =>
        t.type === "text" && createLooseMentionRegExp().test(t.value)))) errors.push("合并文本含无效素材编号。");
    if (blocks.some(text => text.includes("@[node:"))) errors.push("合并文本含未展开的节点引用，请先核对正文。");
    return {
        policy, rows, errors: [...new Set(errors)], prompt, signal: AbortSignal.any(selected.map(i => i.signal)),
        referenceImages: selected.flatMap(i => i.image ? [i.image] : []),
        referenceVideos: selected.flatMap(i => i.video ? [i.video] : []),
        referenceAudios: selected.flatMap(i => i.audio ? [i.audio] : []),
        imageCount: counts.image, videoCount: counts.video, audioCount: counts.audio, textCount: counts.text,
    };
}

// Do not store signed URLs or file contents in queues or history.
export function videoBindings(video: VideoContext) {
    const key = (storageKey?: string, url?: string) => {
        if (storageKey || !url) return storageKey;
        const stream = new Sha256Stream();
        const encoder = new TextEncoder();
        for (let i = 0; i < url.length; i += 65536) stream.update(encoder.encode(url.slice(i, i + 65536)));
        return stream.hex();
    };
    return JSON.stringify([video.policy,
        video.referenceImages.map(i => [i.id, key(i.storageKey, i.url || i.dataUrl)]),
        video.referenceVideos.map(i => [i.id, key(i.storageKey, i.url)]),
        video.referenceAudios.map(i => [i.id, key(i.storageKey, i.url)])]);
}

export function videoContext(node: ReadonlyCanvasNode, nodes: readonly ReadonlyCanvasNode[], connections: readonly ReadonlyCanvasConnection[],
    prompt: string, mode: "render" | "execute", binding?: ScopeBinding): VideoContext {
    if (node.metadata?.videoPromptPolicy === "saved") {
        const signal = new AbortController().signal;
        const previous = (node.metadata.references ?? []).map((ref, index): NodeGenerationResourceInput => {
            const nodeId = "saved-" + index;
            const title = "上次素材 " + (index + 1);
            const input = { id: nodeId, name: title, ...("storageKey" in ref ? { storageKey: ref.storageKey } : { url: ref.url }) };
            const base = { nodeId, title, signal, type: ref.kind };
            if (ref.kind === "image") return { ...base, image: { ...input, type: "image/*" } };
            if (ref.kind === "video") return { ...base, video: { ...input, type: "video/*" } };
            return { ...base, audio: { ...input, type: "audio/*" } };
        });
        const result = assembleVideo(previous, prompt, "locked");
        result.policy = "saved";
        if (!previous.length) result.errors.push("没有保存的上次素材，请切换到锁定正文并重新连线。");
        return result;
    }
    const inputs = buildNodeGenerationInputs(node.id, nodes, connections, mode, binding);
    const ctx = assembleVideo(inputs, prompt, node.metadata?.videoPromptPolicy);
    // Never shift subsequent numbers past a failed or still-loading media node.
    const connected = new Set(connections.filter(c => c.toNodeId === node.id).map(c => c.fromNodeId));
    const available = new Set(ctx.rows.map(i => i.nodeId));
    for (const n of nodes) {
        if (!connected.has(n.id) && !(n.metadata?.groupId && connected.has(n.metadata.groupId))) continue;
        if (!["image","video","audio"].includes(n.type) || available.has(n.id)) continue;
        ctx.errors.push("连线素材未就绪，无法确认编号 · " + (n.title || n.id));
    }
    if (mode === "execute") {
        const preview = videoContext(node, nodes, connections, prompt, "render", binding);
        if (preview.errors.length || ctx.prompt !== preview.prompt || videoBindings(ctx) !== videoBindings(preview))
            ctx.errors.push("提交内容与预览不一致，请刷新参考素材后再试。");
    }
    return ctx;
}
