import { requestImageQuestion } from "./image";
import { nanoid } from "nanoid";
import type { ModelMessage } from "ai";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { nodeOpenPanel } from "@infinite-canvas/plugin-sdk/builtin";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import type { AgentChatImage } from "@workbench/stores/use-agent-chat-store";
import { getModelConfigIssue, useConfigStore, modelOptionName } from "@workbench/stores/use-config-store";
import { post, decode, type SubscriptionClient } from "@workbench/components/canvas/work/bridge";
import { availableMedia, nextSpace } from "@workbench/components/canvas/shots/graph";
import { createCanvasNode, imageMetadata, videoMetadata } from "@workbench/lib/canvas/canvas-node-factory";
import { registerCanvasNodeAsset } from "@workbench/lib/canvas/register-canvas-asset";
import { prepareImage } from "@workbench/lib/canvas/canvas-session-media";
import { fitNodeSize } from "@workbench/lib/canvas/canvas-node-size";
import { blobToDataUrl, readImageBlob } from "../image-storage";

export type AgentRoute = {
    provider: SubscriptionClient | "key";
    kind: "text" | "image" | "video";
    model: string;
    effort?: string;
};

async function putResult(
    project: string,
    refs: AgentChatImage[],
    prompt: string,
    model: string,
    signal: AbortSignal,
    output?: Blob,
    video = false,
) {
    const original = output ? await prepareImage(output, signal) : null;
    signal.throwIfAborted();
    const ctx = useAgentStore.getState().canvasContext;
    if (!ctx?.session || !ctx.view || ctx.session.projectId !== project || ctx.signal.aborted)
        throw Error("画布已切换，未写入图片。");
    const { session, view } = ctx;
    const nodes = [...session.getSnapshot().nodes];
    const media = availableMedia(nodes);
    const center = view.getCenter();
    const ops: CanvasDocumentOp[] = [];
    const refsOnCanvas = refs.map((ref) => {
        const isVideo = ref.mimeType.startsWith("video/");
        const known = media.find((m) => m.kind === (isVideo ? "video" : "image") && m.storageKey === ref.storageKey);
        if (known) return known.node;
        const source = createCanvasNode(isVideo ? "video" : "image", center, isVideo ? videoMetadata(ref) : imageMetadata(ref));
        Object.assign(source, fitNodeSize(ref.width, ref.height));
        source.title = ref.name;
        source.position = nextSpace(nodes, center, source.width, source.height);
        nodes.push(source);
        ops.push({ type: "add_node", node: source });
        return source;
    });
    const node = createCanvasNode(
        video ? "video" : "image",
        center,
        original
            ? { ...imageMetadata(original), prompt }
            : { model, composerContent: prompt, ...(video ? { videoMode: "reference" as const } : {}) },
    );
    if (original) Object.assign(node, fitNodeSize(original.width, original.height));
    node.title = (original ? "订阅" : "Key") + " · " + (video ? "视频参考" : refs.length ? "改图" : "生图");
    const last = refsOnCanvas.at(-1);
    node.position = nextSpace(
        nodes,
        last ? { x: last.position.x + last.width + 96 + node.width / 2, y: last.position.y + 120 } : center,
        node.width,
        node.height,
    );
    ops.push({ type: "add_node", node });
    for (const fromNodeId of new Set(refsOnCanvas.map((n) => n.id)))
        ops.push({ type: "connect_nodes", connection: { id: nanoid(), fromNodeId, toNodeId: node.id } });
    signal.throwIfAborted();
    session.transact(ops, { source: { kind: "ui" }, selection: { nodeIds: [node.id], connectionId: null } });
    if (original) void registerCanvasNodeAsset(node, "生成");
    else void executeCommand(nodeOpenPanel, { nodeId: node.id }, { session, scope: view.scope, signal }).catch(() => {});
    void view.focusNode(node.id, signal).catch(() => {});
    if (original?.storageKey)
        return {
            storageKey: original.storageKey,
            name: node.title + ".png",
            width: original.width,
            height: original.height,
            bytes: original.bytes ?? output!.size,
            mimeType: "image/png",
        };
}
export async function runDirect(
    project: string,
    route: AgentRoute,
    prompt: string,
    refs: AgentChatImage[],
    history: ModelMessage[],
    signal: AbortSignal,
    workflow: string,
    config = useConfigStore.getState().config,
): Promise<{ text: string; images?: AgentChatImage[] }> {
    const { provider, kind, model } = route;
    signal.throwIfAborted();
    const marked = refs.map((ref, i) => (ref.name.startsWith("标注参考") ? i + 1 : 0)).filter(Boolean);
    const edit = [marked.length ? "第 " + marked.join("、") + " 张图中的标注只用于指明修改位置，成图中去掉标注。" : "", prompt]
        .filter(Boolean)
        .join("\n");
    if (refs.some((ref) => ref.mimeType.startsWith("video/")) && (kind !== "video" || provider !== "key"))
        throw Error("当前线路无法接收视频，未发送。");
    if (provider === "key") {
        const issue = getModelConfigIssue(config, model);
        if (issue) throw Error(issue.message);
        if (kind === "text") {
            if (refs.length) throw Error("纯文字线路不能发送素材。");
            const text = await requestImageQuestion(
                { ...config, model, systemPrompt: workflow },
                history.flatMap((m) =>
                    (m.role === "user" || m.role === "assistant") && typeof m.content === "string"
                        ? [{ role: m.role, content: m.content }]
                        : [],
                ),
                () => {},
                { signal },
            );
            return { text };
        }
        await putResult(project, refs, edit, model, signal, undefined, kind === "video");
        return {
            text:
                "已建立 " +
                modelOptionName(model) +
                (kind === "video" ? " 视频节点，关联 " : " 图片节点，关联 ") +
                refs.length +
                " 份参考素材。请在节点核对模型支持的参数并确认生成。尚未扣费。",
        };
    }
    const images = await Promise.all(
        refs.map(async (ref) => blobToDataUrl(await readImageBlob(ref.storageKey, undefined, { signal }))),
    );
    const turns = history.slice(0, -1).flatMap((m) => {
        if (m.role !== "user" && m.role !== "assistant") return [];
        const text =
            typeof m.content === "string"
                ? m.content
                : m.content
                      .filter((p) => p.type === "text")
                      .map((p) => p.text)
                      .join("\n")
                      .split("\n参考图：")[0];
        return [{ role: m.role, text }];
    });
    const text =
        kind === "image"
            ? [refs.length ? "以所附图片为基础修改，保留未指定修改的部分。" : "", edit].filter(Boolean).join("\n")
            : [turns.length ? "以下是本次同一订阅的对话记录，仅提供文本上下文。\n" + JSON.stringify(turns) : "", "本轮问题", prompt, workflow]
                  .filter(Boolean)
                  .join("\n");
    const reply = await post<{ image?: string; text?: string }>(
        project,
        "run",
        { provider, model, effort: route.effort, kind, text, images },
        signal,
    );
    signal.throwIfAborted();
    if (kind === "image" && reply.image) {
        const file = new Blob([decode(reply.image)], { type: "image/png" });
        const image = await putResult(project, refs, prompt, model, signal, file);
        return { text: "已将结果放入画布的新图片节点。", images: image ? [image] : undefined };
    }
    if (kind === "text" && reply.text) return { text: reply.text };
    throw Error("客户端没有返回所需结果。请核对原任务，未自动重试。");
}
