import type { CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import { PluginError } from "@infinite-canvas/shared/plugins";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { missingOrder } from "@workbench/lib/canvas/canvas-generation-helpers";
import { canvasMediaReferences } from "@workbench/lib/canvas/canvas-node-factory";
import { resolveModelRequestConfig, findGroupModel, type AiConfig } from "@workbench/stores/use-config-store";
import { videoRequestPlan } from "@workbench/services/api/video";
import type { ReferenceImage } from "@workbench/types/image";
import type { ReferenceVideo, ReferenceAudio } from "@workbench/types/media";
import { branch } from "./graph";
import { assertUnlocked, fileDigest, hash, referenceRecord, sourcesOf } from "./production-refs";

type Request = {
    node: CanvasNodeData;
    prompt: string;
    composer: string;
    config: AiConfig;
    images: ReferenceImage[];
    videos?: ReferenceVideo[];
    audios?: ReferenceAudio[];
    signal: AbortSignal;
    saved?: boolean;
    slot?: string;
};
type Result = NonNullable<CanvasNodeMetadata["productionResult"]>;
export type Choice = "reuse" | "generate" | "cancel";
export type Ask = (title: string, signal: AbortSignal) => Promise<Choice>;
type Proof = { input: string; sources?: Awaited<ReturnType<typeof sourcesOf>>["sources"] };

function resultOf(projectId: string, node: CanvasNodeData) {
    const m = node.metadata;
    const record = m?.productionResult;
    if (m?.status !== "success" || m.tasks?.length || m.webVideoTask || m.webVideoSubmissionId || m.cgerRecoveryId ||
        record?.projectId !== projectId || record.nodeId !== node.id || !record.output || !record.input) return;
    if (node.type === "image" && m.images?.length && (m.images.length !== 1 || m.images[0].status !== "success" ||
        m.images[0].storageKey !== m.storageKey || m.images[0].id !== m.primaryImageId)) return;
    return record;
}

async function fingerprint(session: CanvasSession, req: Request): Promise<Proof | undefined> {
    const { node, config, prompt, composer, images, videos = [], audios = [] } = req;
    if (!["image", "video"].includes(node.type) || req.slot || (node.type === "image" && Number(config.count) !== 1)) return;
    const route = findGroupModel(config, config.model);
    if (!route?.model || !route.group.apiKey?.trim()) return;
    const call = resolveModelRequestConfig(config, config.model);
    const options = node.type === "video"
        ? videoRequestPlan(config, prompt, images, videos, audios, call.scriptId).options
        : [config.size, config.quality, config.background, config.count];
    const cache = new Map<string, Promise<string | undefined>>();
    const refs: string[][] = [];
    for (const [kind, items] of [["image", images], ["video", videos], ["audio", audios]] as const) {
        for (const ref of items) {
            req.signal.throwIfAborted();
            const digest = await fileDigest(kind, ref, cache);
            if (!digest) return;
            refs.push([kind, digest, ref.type]);
        }
    }
    const graph = session.getSnapshot();
    const current = req.saved ? undefined : await sourcesOf(graph, node, cache, composer);
    if (current?.unknown) return;
    const channel = await modelConnectionFingerprint(graph.projectId, route.channel, route.group);
    const input = hash(["production-v2", graph.projectId, node.type, prompt, refs, options,
        config.channelMode, channel, call.model, call.scriptId,
        hash(call.script), call.systemPrompt, call.reasoningEffort, call.agentSettings, config.generationOptions]);
    return { input, sources: current?.sources };
}

async function sameResult(session: CanvasSession, node: CanvasNodeData, input: string) {
    const record = resultOf(session.projectId, node);
    return record?.input === input && record.output === await fileDigest(node.type, node.metadata ?? {}) ? record : undefined;
}

function reuse(session: CanvasSession, req: Request, proof: Proof, found: CanvasNodeData, record: Result) {
    const m = found.metadata!;
    const { config, composer, prompt } = req;
    const metadata: CanvasNodeMetadata = {
        status: "success", prompt, composerContent: composer, model: config.model,
        references: [
            ...canvasMediaReferences("image", req.images),
            ...canvasMediaReferences("video", req.videos ?? []),
            ...canvasMediaReferences("audio", req.audios ?? []),
        ],
        size: config.size, quality: config.quality, background: config.background,
        content: m.storageKey ? undefined : m.content, storageKey: m.storageKey, bytes: m.bytes, mimeType: m.mimeType,
        naturalWidth: m.naturalWidth, naturalHeight: m.naturalHeight, durationMs: m.durationMs,
        ...(found.type === "video" ? {
            seconds: config.videoSeconds, vquality: config.vquality, videoMode: config.videoMode,
            generateAudio: config.videoGenerateAudio, watermark: config.videoWatermark,
        } : { generationType: req.images.length ? "edit" : "generation" }),
    };
    return branch(session, req.node.id, {
        metadata,
        finalize: id => ({
            productionResult: { ...record, nodeId: id, reusedFrom: found.id },
            productionRefs: proof.sources && referenceRecord(session.getSnapshot(), id, proof.sources),
        }),
    });
}

// A receipt exists only after the current submission has delivered a verified local file.
export async function checkProduction(session: CanvasSession, req: Request, ask: Ask) {
    const graph = session.getSnapshot();
    const guard = () => {
        req.signal.throwIfAborted();
        session.signal.throwIfAborted();
        assertUnlocked(session, req.node.id);
        if (graph.revision !== session.getSnapshot().revision || !graph.nodes.includes(req.node))
            throw new PluginError("CANVAS_INPUT_CHANGED");
    };
    guard();
    const proof = await fingerprint(session, req).catch(() => undefined);
    guard();
    if (proof) {
        for (const found of graph.nodes) {
            if (found.type !== req.node.type) continue;
            const record = await sameResult(session, found, proof.input);
            if (!record) continue;
            guard();
            const choice = await ask(found.title, req.signal);
            if (choice === "cancel") return;
            guard();
            const current = await fingerprint(session, req);
            if (current?.input !== proof.input || !await sameResult(session, found, proof.input))
                throw new PluginError("CANVAS_INPUT_CHANGED");
            guard();
            if (choice === "reuse") {
                reuse(session, req, proof, found, record);
                return;
            }
            break;
        }
    }
    const attempt = proof ? crypto.randomUUID() : undefined;
    return {
        guard,
        metadata: { productionAttempt: attempt, productionResult: undefined },
        async record() {
            if (!proof || session.signal.aborted) return;
            const node = session.getSnapshot().nodes.find(n => n.id === req.node.id);
            if (!node || node.metadata?.status !== "success" || node.metadata?.productionAttempt !== attempt || node.metadata?.prompt !== req.prompt) return;
            const output = await fileDigest(node.type, node.metadata);
            if (!output || session.signal.aborted || session.getSnapshot().nodes.find(n => n.id === node.id) !== node) return;
            const result: Result = { projectId: graph.projectId, nodeId: node.id, input: proof.input, output };
            const metadata: CanvasNodeMetadata = { productionResult: result, productionAttempt: undefined };
            if (proof.sources) metadata.productionRefs = referenceRecord(graph, node.id, proof.sources);
            session.updateDocument(doc => ({ ...doc, nodes: doc.nodes.map(n =>
                n.id === node.id && n.metadata?.productionAttempt === attempt ? { ...n, metadata: { ...n.metadata, ...metadata } } : n) }),
                { history: false, source: { kind: "system", id: "generation" } });
        },
    };
}

const preflights = new WeakMap<CanvasSession, Set<string>>();

export async function exclusiveGeneration(session: CanvasSession, id: string, execute: () => Promise<unknown>) {
    const pending = preflights.get(session) ?? new Set<string>();
    if (pending.has(id)) throw new PluginError("CGER_BALANCE_PENDING");
    preflights.set(session, pending);
    pending.add(id);
    try { await execute(); }
    finally { pending.delete(id); }
}

// A stopped listener is not proof that its order has reached a terminal state.
export function assertNoPendingOrder(node: CanvasNodeData) {
    const m = node.metadata;
    if (m?.tasks?.length || m?.webVideoSubmissionId || m?.webVideoTask || m?.status === "loading" ||
        m?.cgerRecoveryId || missingOrder(node) || (m?.status === "error" &&
        /订单待核|订单状态未确认|未确认的订单|未取得.*任务编号|核对原任务|待复核|待核原单|请先找回原单|生成跟踪已中断|CGER_REVIEW_REQUIRED/.test(m.errorDetails ?? "")))
        throw new PluginError("CANVAS_ORDER_PENDING");
}

export function assertCanSubmit(session: CanvasSession, id: string) {
    assertUnlocked(session, id);
    const node = session.getSnapshot().nodes.find(n => n.id === id);
    if (!node) throw new PluginError("PLUGIN_NOT_FOUND");
    assertNoPendingOrder(node);
}
